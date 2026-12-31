/**
 * Project QA Workbench & Living Functionality Tree UI Module (FEAT-096)
 *
 * Pure-ESM module with zero hard DOM globals at import time so every state helper,
 * W3C APG tree keyboard transition, coverage/staleness rollup, and HTML renderer
 * stays directly unit-testable in Node and strictly CSP-compliant (zero inline on*).
 */

import { escapeHtml, sanitizeHexColor } from './minimal-views.js';
import { renderIcon } from './icons.js';

export const QA_WORKBENCH_LENSES = Object.freeze([
  Object.freeze({
    id: 'ui-theme-console-csp',
    label: 'UI / Theme / CSP',
    shortLabel: 'UI / CSP',
  }),
  Object.freeze({
    id: 'api-auth-sse-fuzzer',
    label: 'API / Auth / SSE Fuzzer',
    shortLabel: 'API / SSE',
  }),
  Object.freeze({
    id: 'fresh-first-run-explorer',
    label: 'Fresh First-Run Explorer',
    shortLabel: 'First-Run',
  }),
]);

export const QA_TREE_FILTERS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All' }),
  Object.freeze({ id: 'failing', label: 'Failing' }),
  Object.freeze({ id: 'stale', label: 'Stale' }),
  Object.freeze({ id: 'untested', label: 'Untested' }),
  Object.freeze({ id: 'not_testable', label: 'Not Testable' }),
  Object.freeze({ id: 'commented', label: 'Commented' }),
]);

const ACTIVE_FINDING_STATUSES = new Set(['open', 'reverify_requested']);
const LIVE_SESSION_STATUSES = new Set(['running', 'queued', 'waiting_approval']);

function clampPercent(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function formatShortTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

export function isQaSession(session) {
  if (!session || typeof session !== 'object') return false;
  const meta = session.metadata && typeof session.metadata === 'object' ? session.metadata : {};
  const orch = meta.orchestration && typeof meta.orchestration === 'object' ? meta.orchestration : {};
  return Boolean(
    meta.qa_mode === 'bug-hunt' ||
      meta.qa_mode === 'stage-qa' ||
      meta.stage === 'qa' ||
      meta.reverify_finding_id ||
      orch.qaMode === 'bug_hunt' ||
      orch.qaMode === 'stage_qa' ||
      orch.mode === 'bug_hunt' ||
      orch.qaVerdict
  );
}

function isLiveQaSession(session) {
  if (!isQaSession(session)) return false;
  return LIVE_SESSION_STATUSES.has(String(session.status || ''));
}

/**
 * Normalize backend onboarding status (`unconfigured` | `invalid` | `v1_legacy` | `ready`)
 * into display badge metadata & primary onboarding CTA.
 */
export function normalizeQaOnboardingBadge(onboardingStatus, state = null) {
  let raw = String(onboardingStatus || '').trim().toLowerCase();
  if (!raw && state && typeof state === 'object') {
    if (!state.manifest_present) raw = 'unconfigured';
    else if (!state.manifest_valid) raw = 'invalid';
    else if (Number(state.schema_version || 1) < 2) raw = 'v1_legacy';
    else raw = 'ready';
  }

  if (raw === 'not_configured' || raw === 'unconfigured' || !raw) {
    return {
      status: 'unconfigured',
      label: 'Not Configured',
      tone: 'muted',
      ctaLabel: 'Generate Tree',
      ctaMode: 'bootstrap',
    };
  }
  if (raw === 'invalid') {
    return {
      status: 'invalid',
      label: 'Invalid Manifest',
      tone: 'danger',
      ctaLabel: 'Upgrade to v2',
      ctaMode: 'upgrade_v2',
    };
  }
  if (raw === 'v1' || raw === 'v1_legacy') {
    return {
      status: 'v1_legacy',
      label: 'v1 Legacy',
      tone: 'warn',
      ctaLabel: 'Upgrade to v2',
      ctaMode: 'upgrade_v2',
    };
  }
  return {
    status: 'ready',
    label: 'v2 Tree',
    tone: 'ok',
    ctaLabel: 'Open QA',
    ctaMode: '',
  };
}

function countTreeBehaviors(treeSnapshot) {
  const modules = Array.isArray(treeSnapshot?.modules) ? treeSnapshot.modules : [];
  if (treeSnapshot?.counts && typeof treeSnapshot.counts === 'object') {
    const assertions = Number(treeSnapshot.counts.assertions || 0);
    const notTestable = Number(treeSnapshot.counts.notTestable || 0);
    const behaviors = Number(treeSnapshot.counts.behaviors || 0);
    if (behaviors > 0 || assertions > 0 || notTestable > 0) {
      return {
        modules: Number(treeSnapshot.counts.modules || modules.length),
        assertions,
        notTestable,
        behaviors,
      };
    }
  }
  let assertions = 0;
  let notTestable = 0;
  let behaviors = 0;
  for (const mod of modules) {
    for (const feat of Array.isArray(mod?.features) ? mod.features : []) {
      for (const beh of Array.isArray(feat?.behaviors) ? feat.behaviors : []) {
        behaviors += 1;
        const kind = String(beh?.kind || 'assertion');
        if (kind === 'assertion') assertions += 1;
        else if (kind === 'not_testable') notTestable += 1;
      }
    }
  }
  return { modules: modules.length, assertions, notTestable, behaviors };
}

/**
 * Compute per-project QA rollup metrics (coverage %, open blockers, stale modules,
 * comments, onboarding badge) from an `/api/qa/overview` or `/api/projects/:slug/qa` record.
 */
export function computeProjectQaRollup(entry = {}) {
  const state = entry?.state || null;
  const latestRun = entry?.latestRun || null;
  const counts = entry?.counts || {};
  const staleness = entry?.staleness || null;
  const badge = normalizeQaOnboardingBadge(entry?.onboardingStatus, state);

  let coveragePct = null;
  let coverageSource = 'none';
  const covSummary =
    latestRun?.coverage_summary && typeof latestRun.coverage_summary === 'object'
      ? latestRun.coverage_summary
      : null;

  if (covSummary) {
    const tested = Number(covSummary.testedCount || 0);
    const notTestable = Number(covSummary.notTestableCount || 0);
    if (tested + notTestable > 0) {
      coveragePct = clampPercent((tested / (tested + notTestable)) * 100);
      coverageSource = 'run';
    }
  }

  const treeCounts = countTreeBehaviors(state?.tree_snapshot);
  if (coveragePct === null && treeCounts.assertions + treeCounts.notTestable > 0) {
    coveragePct = clampPercent(
      (treeCounts.assertions / (treeCounts.assertions + treeCounts.notTestable)) * 100
    );
    coverageSource = 'tree';
  }

  const staleModules = Number(
    staleness?.summary?.stale ??
      (Array.isArray(staleness?.staleModuleIds) ? staleness.staleModuleIds.length : 0)
  );
  const totalModules = Number(staleness?.summary?.total ?? treeCounts.modules ?? 0);
  const staleUnknownBase = Boolean(staleness?.staleUnknownBase ?? state?.stale_unknown_base);

  return {
    slug: String(entry?.project?.slug || state?.project_slug || ''),
    name: String(entry?.project?.name || entry?.project?.slug || state?.project_slug || ''),
    color: sanitizeHexColor(entry?.project?.color),
    badge,
    coveragePct,
    coverageSource,
    openBlockers: Number(counts.openBlockers || 0),
    openInconveniences: Number(counts.openInconveniences || 0),
    openFindings: Number(counts.openFindings || 0),
    openComments: Number(counts.openComments || 0),
    applyingComments: Number(counts.applyingComments || 0),
    staleModules,
    totalModules,
    staleUnknownBase,
    detectedAdapter: String(state?.detected_adapter || '').trim(),
    latestVerdict: String(latestRun?.verdict || '').toUpperCase(),
    latestRunAt: latestRun?.completed_at || latestRun?.created_at || null,
  };
}

/**
 * Compute top-nav / mobile QA badge count scoped to `activeProject` (open Confirmed Blockers + live QA runs).
 */
export function computeQaNavBadgeCount({
  overview = null,
  activeProject = 'all',
  activeSessions = [],
} = {}) {
  const scope = String(activeProject || 'all').trim() || 'all';
  const projects = Array.isArray(overview?.projects) ? overview.projects : [];
  let blockers = 0;

  for (const entry of projects) {
    const slug = String(entry?.project?.slug || '').trim();
    if (!slug) continue;
    if (scope !== 'all' && slug !== scope) continue;
    blockers += Number(entry?.counts?.openBlockers || 0);
  }

  let liveRuns = 0;
  for (const sess of Array.isArray(activeSessions) ? activeSessions : []) {
    if (!isLiveQaSession(sess)) continue;
    const sessProj = String(sess?.project || '').trim();
    if (scope !== 'all' && sessProj && sessProj !== scope) continue;
    liveRuns += 1;
  }

  return {
    total: blockers + liveRuns,
    blockers,
    liveRuns,
  };
}

function normalizeNodeLookupId(val) {
  return String(val || '').trim();
}

function indexFindingsByNode(findings = []) {
  const byNode = new Map();
  const byModule = new Map();
  const byFeature = new Map();
  const push = (map, key, item) => {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  };
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || typeof f !== 'object') continue;
    const nodeId = normalizeNodeLookupId(f.node_id);
    const modId = normalizeNodeLookupId(f.module_id);
    const featId = normalizeNodeLookupId(f.feature_id);
    if (nodeId) push(byNode, nodeId, f);
    if (modId) push(byModule, modId, f);
    if (modId && featId) push(byFeature, `${modId}/${featId}`, f);
  }
  return { byNode, byModule, byFeature };
}

function indexCommentsByNode(comments = []) {
  const byNode = new Map();
  for (const c of Array.isArray(comments) ? comments : []) {
    if (!c || typeof c !== 'object') continue;
    const key = normalizeNodeLookupId(c.node_id) || '__root__';
    const list = byNode.get(key);
    if (list) list.push(c);
    else byNode.set(key, [c]);
  }
  return byNode;
}

function indexDanglingPaths(danglingCodePaths = []) {
  const byNode = new Map();
  const byModule = new Map();
  const push = (map, key, item) => {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  };
  for (const d of Array.isArray(danglingCodePaths) ? danglingCodePaths : []) {
    if (!d || typeof d !== 'object') continue;
    const nodeId = normalizeNodeLookupId(d.nodeId ?? d.node_id);
    const modId = normalizeNodeLookupId(d.moduleId ?? d.module_id);
    if (nodeId) push(byNode, nodeId, d);
    if (modId) push(byModule, modId, d);
  }
  return { byNode, byModule };
}

function dedupeById(list = []) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = item?.id || JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function countCommentStates(list = []) {
  let open = 0;
  let applying = 0;
  let applied = 0;
  for (const c of list) {
    const st = String(c?.status || 'open');
    if (st === 'applying') applying += 1;
    else if (st === 'applied') applied += 1;
    else open += 1;
  }
  return { total: list.length, open, applying, applied };
}

function matchesSearchText(node, queryLower) {
  if (!queryLower) return true;
  const fields = [
    node.nodeId,
    node.id,
    node.name,
    node.title,
    node.description,
    node.kind,
    node.partition,
    node.severity,
    node.risk,
    ...(Array.isArray(node.routes) ? node.routes : []),
    ...(Array.isArray(node.codePaths) ? node.codePaths : []),
    ...(Array.isArray(node.lenses) ? node.lenses : []),
  ];
  return fields.some((val) => String(val || '').toLowerCase().includes(queryLower));
}

function matchesFilterPill(node, filterId) {
  if (!filterId || filterId === 'all') return true;
  if (filterId === 'failing') return node.failingCount > 0;
  if (filterId === 'stale') return Boolean(node.isStale);
  if (filterId === 'untested') return Boolean(node.isUntested);
  if (filterId === 'not_testable') return Boolean(node.isNotTestable);
  if (filterId === 'commented') return node.commentCounts.total > 0;
  return true;
}

/**
 * Build the normalized Functionality Tree view model with per-node coverage, staleness,
 * findings, comments, dangling paths, search query, and filter pill preservation.
 */
export function buildFunctionalityTreeViewModel({
  treeSnapshot = null,
  staleness = null,
  findings = [],
  comments = [],
  danglingCodePaths = [],
  latestRun = null,
  state = null,
  query = '',
  filter = 'all',
} = {}) {
  const rawModules = Array.isArray(treeSnapshot?.modules) ? treeSnapshot.modules : [];
  const queryLower = String(query || '').trim().toLowerCase();
  const activeFilter = QA_TREE_FILTERS.some((f) => f.id === filter) ? filter : 'all';

  const findingsIdx = indexFindingsByNode(findings);
  const commentsByNode = indexCommentsByNode(comments);
  const danglingIdx = indexDanglingPaths(danglingCodePaths);
  const staleByModule = staleness?.modulesById && typeof staleness.modulesById === 'object'
    ? staleness.modulesById
    : {};
  const staleUnknownBaseGlobal = Boolean(staleness?.staleUnknownBase ?? state?.stale_unknown_base);
  const moduleQaShas = state?.module_qa_shas && typeof state.module_qa_shas === 'object'
    ? state.module_qa_shas
    : {};
  const lastQaSha = String(state?.last_qa_sha || '').trim();
  const latestRunScopes = Array.isArray(latestRun?.scope_module_ids)
    ? latestRun.scope_module_ids
    : [];

  const byNodeId = {};
  const fullModules = [];
  let totalNodes = 0;

  for (const rawMod of rawModules) {
    if (!rawMod || typeof rawMod !== 'object') continue;
    const modId = String(rawMod.id || '').trim();
    if (!modId) continue;
    const modNodeId = String(rawMod.nodeId || modId);
    const modStaleInfo = staleByModule[modId] || null;
    const staleStatus = modStaleInfo?.status
      ? modStaleInfo.status
      : staleUnknownBaseGlobal
        ? 'stale_unknown_base'
        : 'fresh';
    const modIsStale = staleStatus !== 'fresh';
    const modChangedPaths = Array.isArray(modStaleInfo?.changedPaths)
      ? modStaleInfo.changedPaths
      : [];
    const modHasRunCoverage = Boolean(
      lastQaSha ||
        moduleQaShas[modId] ||
        (latestRun && (latestRunScopes.length === 0 || latestRunScopes.includes(modId)))
    );
    const modIsUntested = !modHasRunCoverage;

    const modDirectFindings = dedupeById([
      ...(findingsIdx.byNode.get(modNodeId) || []),
      ...(findingsIdx.byModule.get(modId) || []),
    ]);
    const modDirectComments = commentsByNode.get(modNodeId) || [];
    const modDangling = dedupeById([
      ...(danglingIdx.byNode.get(modNodeId) || []),
      ...(danglingIdx.byModule.get(modId) || []),
    ]);

    const features = [];
    let modAssertions = 0;
    let modNotTestable = 0;
    let modBehaviors = 0;
    let modCommentList = [...modDirectComments];

    for (const rawFeat of Array.isArray(rawMod.features) ? rawMod.features : []) {
      if (!rawFeat || typeof rawFeat !== 'object') continue;
      const featId = String(rawFeat.id || '').trim();
      if (!featId) continue;
      const featNodeId = String(rawFeat.nodeId || `${modId}/${featId}`);
      const featRoutes = [];
      if (rawFeat.route) featRoutes.push(rawFeat.route);
      for (const r of Array.isArray(rawFeat.routes) ? rawFeat.routes : []) {
        if (r && !featRoutes.includes(r)) featRoutes.push(r);
      }

      const featDirectComments = commentsByNode.get(featNodeId) || [];
      const featDangling = danglingIdx.byNode.get(featNodeId) || [];
      const featDirectFindings = dedupeById([
        ...(findingsIdx.byNode.get(featNodeId) || []),
        ...(findingsIdx.byFeature.get(featNodeId) || []),
      ]);

      const behaviors = [];
      let featAssertions = 0;
      let featNotTestable = 0;
      let featCommentsAgg = [...featDirectComments];
      let featFindingsAgg = [...featDirectFindings];

      for (const rawBeh of Array.isArray(rawFeat.behaviors) ? rawFeat.behaviors : []) {
        if (!rawBeh || typeof rawBeh !== 'object') continue;
        const behId = String(rawBeh.id || '').trim();
        if (!behId) continue;
        const behNodeId = String(rawBeh.nodeId || `${modId}/${featId}/${behId}`);
        const kind = String(rawBeh.kind || 'assertion');
        const behFindings = dedupeById(findingsIdx.byNode.get(behNodeId) || []);
        const behActiveFailing = behFindings.filter((f) => ACTIVE_FINDING_STATUSES.has(f.status));
        const behComments = commentsByNode.get(behNodeId) || [];

        if (kind === 'assertion') featAssertions += 1;
        if (kind === 'not_testable') featNotTestable += 1;

        const behNode = {
          nodeId: behNodeId,
          id: behId,
          level: 3,
          parentId: featNodeId,
          moduleId: modId,
          featureId: featId,
          name: String(rawBeh.title || behId),
          title: String(rawBeh.title || behId),
          description: String(rawBeh.description || ''),
          kind,
          partition: String(rawBeh.partition || 'happy'),
          severity: String(rawBeh.severity || 'blocker'),
          risk: String(rawBeh.risk || rawFeat.risk || rawMod.risk || 'medium'),
          routes: rawBeh.route
            ? [rawBeh.route]
            : rawBeh.effectiveRoute
              ? [rawBeh.effectiveRoute]
              : featRoutes.slice(0, 1),
          codePaths: Array.isArray(rawFeat.codePaths) && rawFeat.codePaths.length > 0
            ? rawFeat.codePaths
            : Array.isArray(rawMod.codePaths)
              ? rawMod.codePaths
              : [],
          lenses: Array.isArray(rawBeh.lenses) && rawBeh.lenses.length > 0
            ? rawBeh.lenses
            : Array.isArray(rawMod.lenses)
              ? rawMod.lenses
              : [],
          staleStatus,
          isStale: modIsStale,
          changedPaths: modChangedPaths,
          isUntested: kind === 'assertion' && modIsUntested,
          isNotTestable: kind === 'not_testable',
          findings: behFindings,
          failingCount: behActiveFailing.length,
          comments: behComments,
          commentCounts: countCommentStates(behComments),
          danglingCodePaths: featDangling,
          children: [],
        };

        behaviors.push(behNode);
        byNodeId[behNodeId] = behNode;
        totalNodes += 1;
        featCommentsAgg.push(...behComments);
        featFindingsAgg.push(...behFindings);
      }

      featFindingsAgg = dedupeById(featFindingsAgg);
      const featActiveFailing = featFindingsAgg.filter((f) =>
        ACTIVE_FINDING_STATUSES.has(f.status)
      );
      const featCoveragePct =
        featAssertions + featNotTestable > 0
          ? clampPercent((featAssertions / (featAssertions + featNotTestable)) * 100)
          : null;

      const featNode = {
        nodeId: featNodeId,
        id: featId,
        level: 2,
        parentId: modNodeId,
        moduleId: modId,
        featureId: featId,
        name: String(rawFeat.name || featId),
        title: String(rawFeat.name || featId),
        description: String(rawFeat.description || ''),
        kind: 'feature',
        risk: String(rawFeat.risk || rawMod.risk || 'medium'),
        routes: featRoutes.length > 0 ? featRoutes : Array.isArray(rawMod.routes) ? rawMod.routes : [],
        codePaths: Array.isArray(rawFeat.codePaths) ? rawFeat.codePaths : [],
        lenses: Array.isArray(rawMod.lenses) ? rawMod.lenses : [],
        staleStatus,
        isStale: modIsStale,
        changedPaths: modChangedPaths,
        isUntested: modIsUntested && featAssertions > 0,
        isNotTestable: featNotTestable > 0 && featAssertions === 0,
        coveragePct: featCoveragePct,
        assertionsCount: featAssertions,
        notTestableCount: featNotTestable,
        findings: featFindingsAgg,
        failingCount: featActiveFailing.length,
        comments: featDirectComments,
        allComments: featCommentsAgg,
        commentCounts: countCommentStates(featCommentsAgg),
        danglingCodePaths: featDangling,
        children: behaviors,
      };

      features.push(featNode);
      byNodeId[featNodeId] = featNode;
      totalNodes += 1;
      modAssertions += featAssertions;
      modNotTestable += featNotTestable;
      modBehaviors += behaviors.length;
      modCommentList.push(...featCommentsAgg);
    }

    const modAllFindings = dedupeById([
      ...modDirectFindings,
      ...features.flatMap((f) => f.findings),
    ]);
    const modActiveFailing = modAllFindings.filter((f) => ACTIVE_FINDING_STATUSES.has(f.status));
    const modCoveragePct =
      modAssertions + modNotTestable > 0
        ? clampPercent((modAssertions / (modAssertions + modNotTestable)) * 100)
        : null;

    const modNode = {
      nodeId: modNodeId,
      id: modId,
      level: 1,
      parentId: null,
      moduleId: modId,
      name: String(rawMod.name || modId),
      title: String(rawMod.name || modId),
      description: String(rawMod.description || ''),
      kind: 'module',
      risk: String(rawMod.risk || 'medium'),
      routes: Array.isArray(rawMod.routes) ? rawMod.routes : [],
      codePaths: Array.isArray(rawMod.codePaths) ? rawMod.codePaths : [],
      lenses: Array.isArray(rawMod.lenses) ? rawMod.lenses : [],
      staleStatus,
      isStale: modIsStale,
      staleUnknownBase: staleStatus === 'stale_unknown_base',
      changedPaths: modChangedPaths,
      isUntested: modIsUntested,
      isNotTestable: modNotTestable > 0 && modAssertions === 0,
      coveragePct: modCoveragePct,
      assertionsCount: modAssertions,
      notTestableCount: modNotTestable,
      behaviorsCount: modBehaviors,
      findings: modAllFindings,
      failingCount: modActiveFailing.length,
      comments: modDirectComments,
      allComments: modCommentList,
      commentCounts: countCommentStates(modCommentList),
      danglingCodePaths: modDangling,
      children: features,
    };

    fullModules.push(modNode);
    byNodeId[modNodeId] = modNode;
    totalNodes += 1;
  }

  // Recursive search + filter preserving ancestor chain
  let visibleCount = 0;
  const filterNode = (node, ancestorMatchedQuery) => {
    const selfQueryMatch = !queryLower || matchesSearchText(node, queryLower);
    const effectiveQueryMatch = selfQueryMatch || ancestorMatchedQuery;
    const filteredChildren = [];
    for (const child of node.children || []) {
      const kept = filterNode(child, effectiveQueryMatch);
      if (kept) filteredChildren.push(kept);
    }
    const selfFilterMatch = matchesFilterPill(node, activeFilter);
    const keepSelf =
      filteredChildren.length > 0 || (effectiveQueryMatch && selfFilterMatch);
    if (!keepSelf) return null;
    visibleCount += 1;
    return {
      ...node,
      children: filteredChildren,
    };
  };

  const modules = [];
  for (const mod of fullModules) {
    const kept = filterNode(mod, false);
    if (kept) modules.push(kept);
  }

  const summary = {
    totalModules: fullModules.length,
    staleModules: fullModules.filter((m) => m.isStale).length,
    failingModules: fullModules.filter((m) => m.failingCount > 0).length,
    commentedModules: fullModules.filter((m) => m.commentCounts.total > 0).length,
    staleUnknownBase: staleUnknownBaseGlobal,
  };

  return {
    modules,
    allModules: fullModules,
    byNodeId,
    summary,
    visibleCount,
    totalNodes,
  };
}

/**
 * Flatten visible tree nodes in visual DFS order for W3C APG keyboard navigation.
 */
export function flattenVisibleTreeNodes(modules = [], expandedIds = new Set()) {
  const expanded = expandedIds instanceof Set ? expandedIds : new Set(expandedIds || []);
  const flat = [];

  const walk = (list, parentId) => {
    const siblingIds = list.map((n) => n.nodeId);
    const siblingBranchIds = list
      .filter((n) => Array.isArray(n.children) && n.children.length > 0)
      .map((n) => n.nodeId);

    for (const node of list) {
      const childNodes = Array.isArray(node.children) ? node.children : [];
      const hasChildren = childNodes.length > 0;
      const isExpanded = hasChildren && expanded.has(node.nodeId);
      flat.push({
        nodeId: node.nodeId,
        level: node.level,
        parentId,
        hasChildren,
        isExpanded,
        siblingIds,
        siblingBranchIds,
        childIds: childNodes.map((c) => c.nodeId),
        node,
      });
      if (isExpanded) {
        walk(childNodes, node.nodeId);
      }
    }
  };

  walk(Array.isArray(modules) ? modules : [], null);
  return flat;
}

/**
 * Pure W3C APG Tree View keyboard navigation transition reducer.
 * Supports: ArrowDown, ArrowUp, ArrowRight, ArrowLeft, Home, End, and `*`.
 */
export function resolveTreeKeyAction(visibleNodes = [], focusedNodeId = '', key = '') {
  if (!Array.isArray(visibleNodes) || visibleNodes.length === 0) {
    return { handled: false };
  }

  let idx = visibleNodes.findIndex((n) => n.nodeId === focusedNodeId);
  if (idx < 0) idx = 0;
  const current = visibleNodes[idx];

  if (key === 'ArrowDown') {
    const next = visibleNodes[Math.min(visibleNodes.length - 1, idx + 1)];
    return { handled: true, focusNodeId: next.nodeId };
  }
  if (key === 'ArrowUp') {
    const prev = visibleNodes[Math.max(0, idx - 1)];
    return { handled: true, focusNodeId: prev.nodeId };
  }
  if (key === 'Home') {
    return { handled: true, focusNodeId: visibleNodes[0].nodeId };
  }
  if (key === 'End') {
    return { handled: true, focusNodeId: visibleNodes[visibleNodes.length - 1].nodeId };
  }
  if (key === 'ArrowRight') {
    if (!current.hasChildren) return { handled: true, focusNodeId: current.nodeId };
    if (!current.isExpanded) {
      return { handled: true, focusNodeId: current.nodeId, expandNodeId: current.nodeId };
    }
    if (current.childIds.length > 0) {
      return { handled: true, focusNodeId: current.childIds[0] };
    }
    return { handled: true, focusNodeId: current.nodeId };
  }
  if (key === 'ArrowLeft') {
    if (current.hasChildren && current.isExpanded) {
      return { handled: true, focusNodeId: current.nodeId, collapseNodeId: current.nodeId };
    }
    if (current.parentId) {
      return { handled: true, focusNodeId: current.parentId };
    }
    return { handled: true, focusNodeId: current.nodeId };
  }
  if (key === '*') {
    return {
      handled: true,
      focusNodeId: current.nodeId,
      expandNodeIds: current.siblingBranchIds.slice(),
    };
  }
  return { handled: false };
}

function renderRunnerStatusPill(runners) {
  const online = Number(runners?.onlineRunners || 0);
  if (online > 0) {
    return `<span class="qa-pill qa-pill-ok">${renderIcon('check', { size: 12 })} ${online} host runner${online === 1 ? '' : 's'} online</span>`;
  }
  return `<span class="qa-pill qa-pill-warn">${renderIcon('alert-triangle', { size: 12 })} No host runners online</span>`;
}

/**
 * Render All-Projects QA Rollup & Existing-Project Onboarding view (`activeProject === 'all'`).
 */
export function renderQaOverviewHtml({
  overview = null,
  runners = null,
  qaPluginsEnabled = true,
  loading = false,
  error = '',
} = {}) {
  const entries = Array.isArray(overview?.projects) ? overview.projects : [];
  const rollups = entries.map((e) => computeProjectQaRollup(e));
  const readyCount = rollups.filter((r) => r.badge.status === 'ready').length;
  const totalBlockers = rollups.reduce((acc, r) => acc + r.openBlockers, 0);
  const totalStale = rollups.reduce((acc, r) => acc + r.staleModules, 0);
  const pluginsOn = overview?.qaPluginsEnabled !== false && qaPluginsEnabled !== false;

  const killSwitchHtml = !pluginsOn
    ? `<div class="qa-banner qa-banner-warn" role="status">
        ${renderIcon('alert-triangle', { size: 15 })}
        <span><strong>QA Plugins Disabled:</strong> Live bug-hunt and re-verification runs are paused by server security profile (<code>qaPlugins=false</code>). Tree browsing, comments, and ticket creation remain available.</span>
      </div>`
    : '';

  const errorHtml = error
    ? `<div class="qa-banner qa-banner-danger" role="alert">
        ${renderIcon('alert-triangle', { size: 15 })}
        <span>${escapeHtml(error)}</span>
      </div>`
    : '';

  const rowsHtml =
    rollups.length === 0
      ? `<div class="qa-empty-card">
          ${renderIcon('flask-conical', { size: 22 })}
          <div class="qa-empty-title">${loading ? 'Loading QA Workbench…' : 'No projects registered yet'}</div>
          <p class="muted small">${loading ? 'Fetching functionality trees and QA telemetry across projects.' : 'Create or import a project to bootstrap its Living Functionality Tree and run module-scoped QA.'}</p>
        </div>`
      : `<div class="qa-overview-list">
          ${rollups
            .map((r) => {
              const covLabel = r.coveragePct === null ? '—' : `${r.coveragePct}%`;
              const covBarWidth = r.coveragePct === null ? 0 : r.coveragePct;
              const staleText = r.staleUnknownBase
                ? 'Unknown base'
                : r.totalModules > 0
                  ? `${r.staleModules}/${r.totalModules} stale`
                  : '—';
              const staleTone = r.staleUnknownBase
                ? 'qa-pill-warn'
                : r.staleModules > 0
                  ? 'qa-pill-warn'
                  : 'qa-pill-muted';
              const stackHint = r.detectedAdapter
                ? `<span class="qa-stack-hint">${escapeHtml(r.detectedAdapter)}</span>`
                : '<span class="qa-stack-hint muted">stack pending sync</span>';

              let primaryAction = '';
              if (r.badge.status === 'unconfigured') {
                primaryAction = `<button type="button" class="btn btn-primary btn-xs" data-qa-apply-project="${escapeHtml(r.slug)}" data-qa-apply-mode="bootstrap">${renderIcon('sparkles', { size: 12 })} Generate Tree</button>`;
              } else if (r.badge.status === 'v1_legacy' || r.badge.status === 'invalid') {
                primaryAction = `<button type="button" class="btn btn-primary btn-xs" data-qa-apply-project="${escapeHtml(r.slug)}" data-qa-apply-mode="upgrade_v2">${renderIcon('refresh-cw', { size: 12 })} Upgrade to v2</button>`;
              } else {
                primaryAction = `<button type="button" class="btn btn-ghost btn-xs" data-qa-hunt-project="${escapeHtml(r.slug)}" ${pluginsOn ? '' : 'disabled title="QA plugins disabled"'}>${renderIcon('play', { size: 12 })} Bug Hunt</button>`;
              }

              const commentsCue =
                r.openComments > 0 || r.applyingComments > 0
                  ? `<span class="qa-pill qa-pill-accent">${r.openComments} open${r.applyingComments > 0 ? ` · ${r.applyingComments} applying` : ''}</span>`
                  : '';

              return `
                <article class="qa-overview-row" data-qa-overview-project="${escapeHtml(r.slug)}">
                  <div class="qa-overview-project">
                    <span class="project-dot" style="background:${r.color}" aria-hidden="true"></span>
                    <div class="qa-overview-project-meta">
                      <div class="qa-overview-project-title">
                        <strong>${escapeHtml(r.name)}</strong>
                        <span class="qa-pill qa-pill-${escapeHtml(r.badge.tone)}">${escapeHtml(r.badge.label)}</span>
                        ${stackHint}
                      </div>
                      <div class="qa-overview-sub muted small">
                        <span>${escapeHtml(r.slug)}</span>
                        ${r.latestVerdict ? `<span>· Last run: <strong>${escapeHtml(r.latestVerdict)}</strong>${r.latestRunAt ? ` (${escapeHtml(formatShortTime(r.latestRunAt))})` : ''}</span>` : '<span>· No QA run recorded</span>'}
                        ${commentsCue}
                      </div>
                    </div>
                  </div>
                  <div class="qa-overview-metrics">
                    <div class="qa-metric-cell">
                      <span class="qa-metric-label">Coverage</span>
                      <div class="qa-cov-inline">
                        <span class="qa-metric-value">${covLabel}</span>
                        <span class="qa-cov-track" aria-hidden="true"><span class="qa-cov-fill" style="width:${covBarWidth}%"></span></span>
                      </div>
                    </div>
                    <div class="qa-metric-cell">
                      <span class="qa-metric-label">Blockers</span>
                      <span class="qa-pill ${r.openBlockers > 0 ? 'qa-pill-danger' : 'qa-pill-muted'}">${r.openBlockers}</span>
                    </div>
                    <div class="qa-metric-cell">
                      <span class="qa-metric-label">Freshness</span>
                      <span class="qa-pill ${staleTone}">${escapeHtml(staleText)}</span>
                    </div>
                  </div>
                  <div class="qa-overview-actions">
                    ${primaryAction}
                    <button type="button" class="btn btn-ghost btn-xs" data-qa-open-project="${escapeHtml(r.slug)}">Open QA</button>
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>`;

  return `
    <div class="qa-workbench-root qa-overview-root" data-qa-scope="all">
      <div class="qa-header-bar">
        <div class="qa-header-copy">
          <h2 class="qa-section-title">${renderIcon('flask-conical', { size: 17 })} Multi-Project QA Rollup &amp; Onboarding</h2>
          <p class="muted small">Inspect Living Functionality Tree coverage, stale modules, and confirmed blockers across every project.</p>
        </div>
        <div class="qa-header-actions">
          ${renderRunnerStatusPill(runners)}
          <button type="button" class="btn btn-ghost btn-xs" data-qa-refresh="true">${renderIcon('refresh-cw', { size: 12 })} Refresh</button>
        </div>
      </div>

      ${killSwitchHtml}
      ${errorHtml}

      <div class="qa-summary-strip">
        <div class="qa-stat-card">
          <span class="qa-stat-label">Projects</span>
          <strong class="qa-stat-value">${rollups.length}</strong>
        </div>
        <div class="qa-stat-card">
          <span class="qa-stat-label">v2 Trees Ready</span>
          <strong class="qa-stat-value">${readyCount}/${rollups.length}</strong>
        </div>
        <div class="qa-stat-card">
          <span class="qa-stat-label">Open Confirmed Blockers</span>
          <strong class="qa-stat-value ${totalBlockers > 0 ? 'qa-text-danger' : ''}">${totalBlockers}</strong>
        </div>
        <div class="qa-stat-card">
          <span class="qa-stat-label">Stale Modules</span>
          <strong class="qa-stat-value ${totalStale > 0 ? 'qa-text-warn' : ''}">${totalStale}</strong>
        </div>
      </div>

      ${rowsHtml}
    </div>
  `;
}

function renderBehaviorBadges(beh) {
  const kind = String(beh.kind || 'assertion');
  if (kind === 'assertion') {
    const sevClass = beh.severity === 'blocker' ? 'qa-pill-danger' : 'qa-pill-warn';
    return `
      <span class="qa-pill qa-pill-accent">assertion</span>
      <span class="qa-pill qa-pill-muted">${escapeHtml(beh.partition || 'happy')}</span>
      <span class="qa-pill ${sevClass}">${escapeHtml(beh.severity || 'blocker')}</span>
    `;
  }
  if (kind === 'intended_behavior') {
    return '<span class="qa-pill qa-pill-ok">intended_behavior</span>';
  }
  if (kind === 'stubbed') {
    return '<span class="qa-pill qa-pill-muted">stubbed</span>';
  }
  return '<span class="qa-pill qa-pill-warn">not_testable</span>';
}

function renderTreeNodeHtml(node, { selectedNodeId, focusedNodeId, expandedIds, qaPluginsEnabled }) {
  const hasChildren = Array.isArray(node.children) && node.children.length > 0;
  const isExpanded = hasChildren && expandedIds.has(node.nodeId);
  const isSelected = node.nodeId === selectedNodeId;
  const isFocused = node.nodeId === focusedNodeId;

  const chevronHtml = hasChildren
    ? `<button type="button" class="qa-tree-toggle" data-qa-toggle-node="${escapeHtml(node.nodeId)}" tabindex="-1" aria-label="${isExpanded ? 'Collapse' : 'Expand'} ${escapeHtml(node.name)}">${renderIcon(isExpanded ? 'chevron-down' : 'chevron-right', { size: 13 })}</button>`
    : '<span class="qa-tree-leaf-spacer" aria-hidden="true"></span>';

  let metaHtml = '';
  let actionsHtml = '';

  if (node.level === 1) {
    const stalePill = node.staleUnknownBase
      ? '<span class="qa-pill qa-pill-warn" title="Last QA baseline SHA is not reachable in git history">Unknown Base</span>'
      : node.isStale
        ? `<span class="qa-pill qa-pill-warn" title="Changed files since last QA">Stale (${node.changedPaths.length})</span>`
        : '<span class="qa-pill qa-pill-ok">Fresh</span>';
    const covLabel = node.coveragePct === null ? '—' : `${node.coveragePct}%`;
    const riskClass =
      node.risk === 'high' ? 'qa-pill-danger' : node.risk === 'low' ? 'qa-pill-muted' : 'qa-pill-warn';
    const failingPill =
      node.failingCount > 0
        ? `<span class="qa-pill qa-pill-danger">${node.failingCount} failing</span>`
        : '';
    const danglingPill =
      node.danglingCodePaths.length > 0
        ? `<span class="qa-pill qa-pill-warn" title="Dangling codePaths detected">${node.danglingCodePaths.length} dangling</span>`
        : '';
    const commentPill =
      node.commentCounts.total > 0
        ? `<span class="qa-pill qa-pill-accent">${node.commentCounts.total} note${node.commentCounts.total === 1 ? '' : 's'}</span>`
        : '';

    metaHtml = `
      <span class="qa-pill ${riskClass}">${escapeHtml(node.risk)}</span>
      ${stalePill}
      <span class="qa-tree-cov">${escapeHtml(covLabel)}</span>
      ${failingPill}
      ${danglingPill}
      ${commentPill}
    `;
    actionsHtml = `
      <button type="button" class="btn btn-ghost btn-xs qa-tree-action" data-qa-hunt-module="${escapeHtml(node.id)}" tabindex="-1" ${qaPluginsEnabled ? '' : 'disabled title="QA plugins disabled"'} title="Run module-scoped Bug Hunt">${renderIcon('play', { size: 11 })} Hunt Module</button>
      <button type="button" class="btn btn-ghost btn-xs qa-tree-action" data-qa-comment-node="${escapeHtml(node.nodeId)}" tabindex="-1" title="Comment on this module">${renderIcon('message-square', { size: 11 })} Comment</button>
    `;
  } else if (node.level === 2) {
    const routeTag = node.routes[0] ? `<code class="qa-inline-code">${escapeHtml(node.routes[0])}</code>` : '';
    const failingPill =
      node.failingCount > 0
        ? `<span class="qa-pill qa-pill-danger">${node.failingCount} failing</span>`
        : '';
    const commentPill =
      node.commentCounts.total > 0
        ? `<span class="qa-pill qa-pill-accent">${node.commentCounts.total}</span>`
        : '';
    metaHtml = `
      ${routeTag}
      ${failingPill}
      ${commentPill}
    `;
    actionsHtml = `
      <button type="button" class="btn btn-ghost btn-xs qa-tree-action" data-qa-comment-node="${escapeHtml(node.nodeId)}" tabindex="-1" title="Comment on this feature">${renderIcon('message-square', { size: 11 })}</button>
    `;
  } else {
    const failingPill =
      node.failingCount > 0
        ? `<span class="qa-pill qa-pill-danger">${node.failingCount} failing</span>`
        : '';
    const commentPill =
      node.commentCounts.total > 0
        ? `<span class="qa-pill qa-pill-accent">${node.commentCounts.total}</span>`
        : '';
    metaHtml = `
      ${renderBehaviorBadges(node)}
      ${failingPill}
      ${commentPill}
    `;
    actionsHtml = `
      <button type="button" class="btn btn-ghost btn-xs qa-tree-action" data-qa-comment-node="${escapeHtml(node.nodeId)}" tabindex="-1" title="Comment on this behavior">${renderIcon('message-square', { size: 11 })}</button>
    `;
  }

  const childrenHtml =
    hasChildren && isExpanded
      ? `<div class="qa-tree-group" role="group">
          ${node.children
            .map((child) =>
              renderTreeNodeHtml(child, {
                selectedNodeId,
                focusedNodeId,
                expandedIds,
                qaPluginsEnabled,
              })
            )
            .join('')}
        </div>`
      : '';

  return `
    <div
      class="qa-tree-item qa-tree-level-${node.level}"
      role="treeitem"
      data-qa-node-id="${escapeHtml(node.nodeId)}"
      aria-level="${node.level}"
      aria-selected="${isSelected ? 'true' : 'false'}"
      ${hasChildren ? `aria-expanded="${isExpanded ? 'true' : 'false'}"` : ''}
      tabindex="${isFocused ? '0' : '-1'}"
    >
      <div class="qa-tree-row ${isSelected ? 'is-selected' : ''}" data-qa-select-node="${escapeHtml(node.nodeId)}">
        ${chevronHtml}
        <div class="qa-tree-row-main">
          <span class="qa-tree-label">${escapeHtml(node.name)}</span>
          <div class="qa-tree-meta">${metaHtml}</div>
        </div>
        <div class="qa-tree-row-actions">${actionsHtml}</div>
      </div>
      ${childrenHtml}
    </div>
  `;
}

function renderCommentCardsHtml(list) {
  return `<div class="qa-comments-list">
    ${list
      .map((c) => {
        const st = String(c.status || 'open');
        const pillClass =
          st === 'applying' ? 'qa-pill-warn' : st === 'applied' ? 'qa-pill-ok' : 'qa-pill-accent';
        const linkHtml =
          st === 'applying' && c.apply_item_id
            ? `<button type="button" class="btn btn-ghost btn-xs" data-qa-open-item="${escapeHtml(c.apply_item_id)}">Open ${escapeHtml(c.apply_item_id)}</button>`
            : '';
        const deleteHtml =
          st === 'applying'
            ? '<span class="muted small" title="Locked while applying">Locked</span>'
            : `<button type="button" class="icon-btn qa-comment-delete-btn" data-qa-delete-comment="${escapeHtml(c.id)}" title="Delete comment" aria-label="Delete comment">${renderIcon('x', { size: 12 })}</button>`;
        const pathCue = c.node_path ? `<code class="qa-inline-code">${escapeHtml(c.node_path)}</code>` : '';
        return `
          <div class="qa-comment-card qa-comment-status-${escapeHtml(st)}" data-qa-comment-id="${escapeHtml(c.id)}">
            <div class="qa-comment-head">
              <span class="qa-pill ${pillClass}">${escapeHtml(st)}</span>
              ${pathCue}
              <span class="muted small">${escapeHtml(formatShortTime(c.created_at))}</span>
              <div class="qa-comment-head-actions">
                ${linkHtml}
                ${deleteHtml}
              </div>
            </div>
            <div class="qa-comment-body">${escapeHtml(c.comment)}</div>
          </div>
        `;
      })
      .join('')}
  </div>`;
}

function renderInspectorPaneHtml({ selectedNode, comments, byNodeId = null, projectSlug }) {
  const targetNodeId = selectedNode ? selectedNode.nodeId : '';
  const targetLabel = selectedNode ? selectedNode.name : 'Project Tree Root';
  const targetPath = selectedNode ? selectedNode.nodeId : 'root';
  const allComments = Array.isArray(comments) ? comments : [];

  const nodeComments = allComments.filter((c) => {
    const cid = String(c?.node_id || '').trim();
    if (!selectedNode) return !cid || cid === 'root' || (byNodeId && !byNodeId[cid]);
    return cid === selectedNode.nodeId;
  });

  const unmappedComments = selectedNode
    ? allComments.filter((c) => {
        const cid = String(c?.node_id || '').trim();
        return !cid || cid === 'root' || (byNodeId && !byNodeId[cid]);
      })
    : [];

  const codePathsHtml =
    selectedNode && selectedNode.codePaths.length > 0
      ? `<div class="qa-chip-list">${selectedNode.codePaths.map((p) => `<code class="qa-code-chip">${escapeHtml(p)}</code>`).join('')}</div>`
      : '<p class="muted small">No codePaths declared on this node.</p>';

  const routesHtml =
    selectedNode && selectedNode.routes.length > 0
      ? `<div class="qa-chip-list">${selectedNode.routes.map((r) => `<code class="qa-code-chip">${escapeHtml(r)}</code>`).join('')}</div>`
      : '<p class="muted small">No routes declared on this node.</p>';

  const lensesHtml =
    selectedNode && selectedNode.lenses.length > 0
      ? `<div class="qa-chip-list">${selectedNode.lenses.map((l) => `<span class="qa-pill qa-pill-accent">${escapeHtml(l)}</span>`).join('')}</div>`
      : '<p class="muted small">Uses default project lenses.</p>';

  let changedHtml = '<p class="muted small">Fresh — no changed files since last QA baseline.</p>';
  if (selectedNode?.staleStatus === 'stale_unknown_base') {
    changedHtml = `<div class="qa-inline-alert qa-inline-alert-warn">
      ${renderIcon('alert-triangle', { size: 14 })}
      <span><strong>Unknown Base SHA:</strong> Previous QA commit is missing or rewritten in git history; re-verify this module to establish a fresh baseline.</span>
    </div>`;
  } else if (selectedNode && selectedNode.changedPaths.length > 0) {
    changedHtml = `<ul class="qa-path-list">${selectedNode.changedPaths.map((p) => `<li><code>${escapeHtml(p)}</code></li>`).join('')}</ul>`;
  }

  const danglingHtml =
    selectedNode && selectedNode.danglingCodePaths.length > 0
      ? `<div class="qa-inspector-section">
          <div class="qa-inspector-heading qa-text-warn">${renderIcon('alert-triangle', { size: 13 })} Dangling Code Paths (${selectedNode.danglingCodePaths.length})</div>
          <ul class="qa-path-list">
            ${selectedNode.danglingCodePaths
              .map(
                (d) =>
                  `<li><code>${escapeHtml(d.codePath || d.code_path || '')}</code> — <span class="muted small">${escapeHtml(d.detail || d.reason || 'missing')}</span></li>`
              )
              .join('')}
          </ul>
        </div>`
      : '';

  const linkedFindingsHtml =
    selectedNode && selectedNode.findings.length > 0
      ? `<div class="qa-inspector-section">
          <div class="qa-inspector-heading">Linked Findings (${selectedNode.findings.length})</div>
          <div class="qa-linked-findings">
            ${selectedNode.findings
              .map(
                (f) => `
                  <button type="button" class="qa-linked-finding-row" data-qa-right-tab="findings" data-qa-focus-finding="${escapeHtml(f.id)}">
                    <span class="qa-pill ${f.tier === 'blocker' ? 'qa-pill-danger' : 'qa-pill-warn'}">${escapeHtml(f.tier)}</span>
                    <span class="qa-linked-finding-title">${escapeHtml(f.title)}</span>
                    <span class="qa-pill qa-pill-muted">${escapeHtml(f.status)}</span>
                  </button>
                `
              )
              .join('')}
          </div>
        </div>`
      : '';

  const commentsListHtml =
    nodeComments.length > 0
      ? renderCommentCardsHtml(nodeComments)
      : '<p class="muted small">No pinned comments on this node yet. Add a note to bundle into a tree PR.</p>';

  const unmappedCommentsHtml =
    unmappedComments.length > 0
      ? `<div class="qa-inspector-section">
          <div class="qa-inspector-heading">${renderIcon('message-square', { size: 13 })} Project-Level &amp; Unmapped Comments (${unmappedComments.length})</div>
          ${renderCommentCardsHtml(unmappedComments)}
        </div>`
      : '';

  return `
    <div class="qa-inspector-pane">
      <div class="qa-inspector-header">
        <div>
          <div class="qa-inspector-title">${escapeHtml(targetLabel)}</div>
          <div class="muted small"><code>${escapeHtml(targetPath)}</code>${selectedNode ? ` · Level ${selectedNode.level}` : ''}</div>
        </div>
        ${selectedNode ? `<span class="qa-pill qa-pill-muted">${escapeHtml(selectedNode.kind)}</span>` : ''}
      </div>

      ${selectedNode?.description ? `<p class="qa-inspector-desc">${escapeHtml(selectedNode.description)}</p>` : ''}

      ${
        selectedNode
          ? `
        <div class="qa-inspector-section">
          <div class="qa-inspector-heading">Code Paths</div>
          ${codePathsHtml}
        </div>
        <div class="qa-inspector-section">
          <div class="qa-inspector-heading">Routes</div>
          ${routesHtml}
        </div>
        <div class="qa-inspector-section">
          <div class="qa-inspector-heading">Adversarial Lenses</div>
          ${lensesHtml}
        </div>
        <div class="qa-inspector-section">
          <div class="qa-inspector-heading">Changed Files Since Last QA</div>
          ${changedHtml}
        </div>
        ${danglingHtml}
        ${linkedFindingsHtml}
      `
          : '<p class="muted small">Select any Module, Feature, or Behavior node in the tree to inspect its codePaths, routes, staleness, and linked findings.</p>'
      }

      <div class="qa-inspector-section">
        <div class="qa-inspector-heading">${renderIcon('message-square', { size: 13 })} Pinned Tree Comments (${nodeComments.length})</div>
        ${commentsListHtml}
        <form class="qa-comment-form" data-qa-comment-form="true" data-qa-project="${escapeHtml(projectSlug)}">
          <input type="hidden" name="nodeId" value="${escapeHtml(targetNodeId)}" />
          <input type="hidden" name="nodePath" value="${escapeHtml(targetPath)}" />
          <textarea
            class="qa-comment-input"
            name="comment"
            rows="2"
            placeholder="Suggest an edit, missing assertion, or intended_behavior guardrail for ${escapeHtml(targetLabel)}…"
            aria-label="Tree node comment"
            required
          ></textarea>
          <div class="qa-comment-form-foot">
            <span class="muted small">Saved as <strong>open</strong> until bundled via Apply Comments (PR).</span>
            <button type="submit" class="btn btn-primary btn-xs">Pin Comment</button>
          </div>
        </form>
      </div>
      ${unmappedCommentsHtml}
    </div>
  `;
}

function renderFindingCardHtml(f, { qaPluginsEnabled }) {
  const isClosed = ['dismissed', 'intended_behavior', 'resolved'].includes(String(f.status || ''));
  const statusTone =
    f.status === 'open'
      ? 'qa-pill-danger'
      : f.status === 'reverify_requested'
        ? 'qa-pill-warn'
        : f.status === 'ticket_created'
          ? 'qa-pill-accent'
          : 'qa-pill-ok';

  const jumpNodeId = f.node_id || (f.module_id && f.feature_id ? `${f.module_id}/${f.feature_id}` : f.module_id);
  const jumpBtn = jumpNodeId
    ? `<button type="button" class="btn btn-ghost btn-xs" data-qa-jump-node="${escapeHtml(jumpNodeId)}">Jump to Node</button>`
    : '';
  const ticketLinkBtn = f.linked_item_id
    ? `<button type="button" class="btn btn-ghost btn-xs" data-qa-open-item="${escapeHtml(f.linked_item_id)}">Ticket ${escapeHtml(f.linked_item_id)}</button>`
    : '';

  return `
    <article class="qa-finding-card" data-qa-finding-id="${escapeHtml(f.id)}">
      <div class="qa-finding-head">
        <div class="qa-finding-title-wrap">
          <strong class="qa-finding-title">${escapeHtml(f.title || 'Untitled finding')}</strong>
          <div class="qa-finding-badges">
            <span class="qa-pill ${statusTone}">${escapeHtml(f.status || 'open')}</span>
            ${f.tool ? `<code class="qa-inline-code">${escapeHtml(f.tool)}</code>` : ''}
            ${f.route ? `<code class="qa-inline-code">${escapeHtml(f.route)}</code>` : ''}
          </div>
        </div>
        <div class="qa-finding-links">
          ${jumpBtn}
          ${ticketLinkBtn}
        </div>
      </div>

      ${
        f.evidence
          ? `<div class="qa-finding-block">
              <span class="qa-finding-block-label">Observed Evidence</span>
              <pre class="qa-evidence-pre">${escapeHtml(f.evidence)}</pre>
            </div>`
          : ''
      }
      ${
        f.repro
          ? `<div class="qa-finding-block">
              <span class="qa-finding-block-label">Reproduction</span>
              <pre class="qa-evidence-pre">${escapeHtml(f.repro)}</pre>
            </div>`
          : ''
      }

      <div class="qa-finding-actions">
        ${
          !f.linked_item_id
            ? `<button type="button" class="btn btn-primary btn-xs" data-qa-triage-id="${escapeHtml(f.id)}" data-qa-triage-action="create_ticket">${renderIcon('bug', { size: 11 })} Create Bug Ticket</button>`
            : ''
        }
        <button type="button" class="btn btn-ghost btn-xs" data-qa-triage-id="${escapeHtml(f.id)}" data-qa-triage-action="mark_intended_behavior">${renderIcon('check', { size: 11 })} Mark Intended Behavior</button>
        <button type="button" class="btn btn-ghost btn-xs" data-qa-triage-id="${escapeHtml(f.id)}" data-qa-triage-action="reverify" ${qaPluginsEnabled ? '' : 'disabled title="QA plugins disabled"'}>${renderIcon('refresh-cw', { size: 11 })} Re-verify Module</button>
        ${
          isClosed
            ? `<button type="button" class="btn btn-ghost btn-xs" data-qa-triage-id="${escapeHtml(f.id)}" data-qa-triage-action="reopen">Reopen</button>`
            : `<button type="button" class="btn btn-ghost btn-xs" data-qa-triage-id="${escapeHtml(f.id)}" data-qa-triage-action="dismiss">${renderIcon('x', { size: 11 })} Dismiss</button>`
        }
      </div>
    </article>
  `;
}

function renderFindingsPaneHtml({ findings = [], qaPluginsEnabled = true }) {
  const list = Array.isArray(findings) ? findings : [];
  const blockers = list.filter((f) => f && f.tier === 'blocker');
  const inconveniences = list.filter((f) => f && f.tier !== 'blocker');

  if (list.length === 0) {
    return `
      <div class="qa-empty-card">
        ${renderIcon('check', { size: 20 })}
        <div class="qa-empty-title">No persisted QA findings</div>
        <p class="muted small">Proof-or-Silence verified findings from Bug Hunts and Stage QA runs appear here grouped by tier.</p>
      </div>
    `;
  }

  return `
    <div class="qa-findings-pane">
      <section class="qa-findings-group">
        <div class="qa-inspector-heading qa-text-danger">${renderIcon('bug', { size: 13 })} Confirmed Blockers (${blockers.length})</div>
        ${
          blockers.length > 0
            ? blockers.map((f) => renderFindingCardHtml(f, { qaPluginsEnabled })).join('')
            : '<p class="muted small">No confirmed blockers recorded.</p>'
        }
      </section>
      <section class="qa-findings-group">
        <div class="qa-inspector-heading qa-text-warn">${renderIcon('alert-triangle', { size: 13 })} UX Inconveniences (${inconveniences.length})</div>
        ${
          inconveniences.length > 0
            ? inconveniences.map((f) => renderFindingCardHtml(f, { qaPluginsEnabled })).join('')
            : '<p class="muted small">No UX inconveniences recorded.</p>'
        }
      </section>
    </div>
  `;
}

function renderQaChatAndRunsPaneHtml({
  runs = [],
  liveFeed = [],
  allModules = [],
  selectedModules = [],
  selectedLenses = [],
  composerText = '',
  qaPluginsEnabled = true,
  projectSlug = '',
}) {
  const selectedModSet = new Set(selectedModules || []);
  const selectedLensSet = new Set(selectedLenses || []);

  const moduleChipsHtml =
    allModules.length > 0
      ? allModules
          .map((m) => {
            const active = selectedModSet.has(m.id);
            return `<button type="button" class="qa-chip-toggle ${active ? 'is-active' : ''}" data-qa-toggle-composer-module="${escapeHtml(m.id)}" aria-pressed="${active ? 'true' : 'false'}">${escapeHtml(m.name)}</button>`;
          })
          .join('')
      : '<span class="muted small">All configured surfaces</span>';

  const lensChipsHtml = QA_WORKBENCH_LENSES.map((l) => {
    const active = selectedLensSet.has(l.id);
    return `<button type="button" class="qa-chip-toggle ${active ? 'is-active' : ''}" data-qa-toggle-composer-lens="${escapeHtml(l.id)}" aria-pressed="${active ? 'true' : 'false'}" title="${escapeHtml(l.label)}">${escapeHtml(l.shortLabel)}</button>`;
  }).join('');

  const liveFeedHtml =
    Array.isArray(liveFeed) && liveFeed.length > 0
      ? `<div class="qa-inspector-section">
          <div class="qa-inspector-heading">${renderIcon('sparkles', { size: 13 })} Live QA Stream</div>
          <div class="qa-live-feed">
            ${liveFeed
              .slice(-15)
              .map(
                (ev) => `
                  <div class="qa-feed-entry qa-feed-${escapeHtml(ev.kind || 'status')}">
                    <div class="qa-feed-meta">
                      <strong>${escapeHtml(ev.sender || 'QA Agent')}</strong>
                      <span class="muted small">${escapeHtml(formatShortTime(ev.at))}</span>
                    </div>
                    <div class="qa-feed-body">${escapeHtml(ev.text || '')}</div>
                  </div>
                `
              )
              .join('')}
          </div>
        </div>`
      : '';

  const runsHtml =
    Array.isArray(runs) && runs.length > 0
      ? `<div class="qa-runs-list">
          ${runs
            .map((run) => {
              const verdict = String(run.verdict || '').toUpperCase();
              const verdictTone =
                verdict === 'FAIL'
                  ? 'qa-pill-danger'
                  : verdict === 'PASS_WITH_NOTES'
                    ? 'qa-pill-warn'
                    : 'qa-pill-ok';
              const modeLabel = run.mode === 'bug_hunt' ? 'Bug Hunt' : 'Stage QA';
              const covSummaryText = run.coverage_summary?.summary || '';
              const scopeMods = Array.isArray(run.scope_module_ids) ? run.scope_module_ids : [];
              return `
                <article class="qa-run-card" data-qa-run-id="${escapeHtml(run.id)}">
                  <div class="qa-run-head">
                    <div class="qa-run-badges">
                      <span class="qa-pill qa-pill-accent">${escapeHtml(modeLabel)}</span>
                      <span class="qa-pill ${verdictTone}">${escapeHtml(verdict || 'UNKNOWN')}</span>
                      ${run.branch ? `<code class="qa-inline-code">${escapeHtml(run.branch)}</code>` : ''}
                    </div>
                    <div class="qa-run-meta muted small">
                      ${run.item_id ? `<button type="button" class="btn btn-ghost btn-xs" data-qa-open-item="${escapeHtml(run.item_id)}">${escapeHtml(run.item_id)}</button>` : ''}
                      <span>${renderIcon('clock', { size: 11 })} ${escapeHtml(formatShortTime(run.completed_at || run.created_at))}</span>
                    </div>
                  </div>
                  ${run.summary ? `<p class="qa-run-summary">${escapeHtml(run.summary)}</p>` : ''}
                  <div class="qa-run-details muted small">
                    ${scopeMods.length > 0 ? `<span>Modules: <code>${escapeHtml(scopeMods.join(', '))}</code></span>` : '<span>Scope: full manifest</span>'}
                    ${covSummaryText ? `<span>· ${escapeHtml(covSummaryText)}</span>` : ''}
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>`
      : '<p class="muted small">No persisted QA runs yet. Use Hunt Module or the QA Composer below to start a live verification sweep.</p>';

  return `
    <div class="qa-chat-pane">
      ${liveFeedHtml}

      <div class="qa-inspector-section">
        <div class="qa-inspector-heading">${renderIcon('clock', { size: 13 })} Recent QA Runs (${runs.length})</div>
        ${runsHtml}
      </div>

      <form class="qa-composer-card" data-qa-composer-form="true" data-qa-project="${escapeHtml(projectSlug)}">
        <div class="qa-inspector-heading">${renderIcon('sparkles', { size: 13 })} QA Agent Composer</div>
        <div class="qa-composer-chips-row">
          <span class="qa-composer-chips-label">Modules</span>
          <div class="qa-chip-list">${moduleChipsHtml}</div>
        </div>
        <div class="qa-composer-chips-row">
          <span class="qa-composer-chips-label">Lenses</span>
          <div class="qa-chip-list">${lensChipsHtml}</div>
        </div>
        <textarea
          class="qa-composer-input"
          name="prompt"
          rows="3"
          data-qa-composer-input="true"
          placeholder="Ask the QA agent to probe an edge case, verify a regression, or re-test selected modules…"
          aria-label="QA agent instruction"
          ${qaPluginsEnabled ? '' : 'disabled'}
        >${escapeHtml(composerText)}</textarea>
        <div class="qa-composer-foot">
          <span class="muted small">${qaPluginsEnabled ? 'Dispatches a sandboxed read-only bug-hunt turn without opening the agent drawer.' : 'Disabled because qaPlugins is turned off in server config.'}</span>
          <button type="submit" class="btn btn-primary btn-xs" ${qaPluginsEnabled ? '' : 'disabled'}>${renderIcon('play', { size: 11 })} Run QA Check</button>
        </div>
      </form>
    </div>
  `;
}

/**
 * Render single-project QA Workbench (Onboarding/Upgrade banner + W3C APG Functionality Tree + Inspector/Findings/QA Chat).
 */
export function renderProjectQaWorkbenchHtml({
  projectQa = null,
  uiState = {},
  runners = null,
  liveFeed = [],
  qaPluginsEnabled = true,
  loading = false,
  error = '',
} = {}) {
  const project = projectQa?.project || {};
  const slug = String(project.slug || uiState.projectSlug || '').trim();
  const projectName = String(project.name || slug || 'Project');
  const state = projectQa?.state || null;
  const staleness = projectQa?.staleness || null;
  const runs = Array.isArray(projectQa?.runs) ? projectQa.runs : [];
  const findings = Array.isArray(projectQa?.findings) ? projectQa.findings : [];
  const comments = Array.isArray(projectQa?.comments) ? projectQa.comments : [];
  const latestRun = projectQa?.latestRun || runs[0] || null;
  const pluginsOn = projectQa?.qaPluginsEnabled !== false && qaPluginsEnabled !== false;
  const badge = normalizeQaOnboardingBadge(projectQa?.onboardingStatus, state);
  const openCommentsCount = comments.filter((c) => (c.status || 'open') === 'open').length;
  const applyingCommentsCount = comments.filter((c) => c.status === 'applying').length;
  const openBlockersCount = findings.filter(
    (f) => f.tier === 'blocker' && ACTIVE_FINDING_STATUSES.has(f.status)
  ).length;

  const treeVm = buildFunctionalityTreeViewModel({
    treeSnapshot: state?.tree_snapshot || null,
    staleness,
    findings,
    comments,
    danglingCodePaths: state?.dangling_code_paths || [],
    latestRun,
    state,
    query: uiState.search || '',
    filter: uiState.filter || 'all',
  });

  const expandedIds =
    uiState.expandedIds instanceof Set
      ? uiState.expandedIds
      : new Set(Array.isArray(uiState.expandedIds) ? uiState.expandedIds : []);
  const visibleNodes = flattenVisibleTreeNodes(treeVm.modules, expandedIds);
  const selectedNodeId =
    uiState.selectedNodeId && treeVm.byNodeId[uiState.selectedNodeId]
      ? uiState.selectedNodeId
      : visibleNodes[0]?.nodeId || '';
  const focusedNodeId =
    uiState.focusedNodeId && visibleNodes.some((n) => n.nodeId === uiState.focusedNodeId)
      ? uiState.focusedNodeId
      : selectedNodeId || visibleNodes[0]?.nodeId || '';
  const selectedNode = selectedNodeId ? treeVm.byNodeId[selectedNodeId] || null : null;
  const rightTab = ['inspector', 'findings', 'chat'].includes(uiState.rightTab)
    ? uiState.rightTab
    : 'inspector';

  const rollup = computeProjectQaRollup({
    project,
    onboardingStatus: projectQa?.onboardingStatus,
    state,
    latestRun,
    counts: {
      openFindings: findings.filter((f) => ACTIVE_FINDING_STATUSES.has(f.status)).length,
      openBlockers: openBlockersCount,
      openComments: openCommentsCount,
      applyingComments: applyingCommentsCount,
    },
    staleness,
  });

  // Top onboarding / upgrade / ready action banner
  let statusBannerHtml = '';
  if (badge.status === 'unconfigured') {
    const stackText = state?.detected_adapter
      ? `Detected runtime stack: <code>${escapeHtml(state.detected_adapter)}</code>.`
      : 'Stack auto-detection will run on your host runner via <code>handoff qa-seed --json</code>.';
    statusBannerHtml = `
      <div class="qa-banner qa-banner-accent">
        <div class="qa-banner-body">
          <div class="qa-banner-title">${renderIcon('sparkles', { size: 15 })} Onboard ${escapeHtml(projectName)} to QA Workbench</div>
          <p class="small"><code>.handoff/qa.json</code> is not configured yet. ${stackText} ${renderRunnerStatusPill(runners)}</p>
        </div>
        <div class="qa-banner-actions">
          <button type="button" class="btn btn-primary btn-sm" data-qa-apply-project="${escapeHtml(slug)}" data-qa-apply-mode="bootstrap">${renderIcon('sparkles', { size: 13 })} Generate Functionality Tree</button>
        </div>
      </div>
    `;
  } else if (badge.status === 'v1_legacy' || badge.status === 'invalid') {
    const errs = Array.isArray(state?.manifest_errors) ? state.manifest_errors : [];
    const errListHtml =
      errs.length > 0
        ? `<ul class="qa-error-list">${errs.slice(0, 5).map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul>`
        : '';
    statusBannerHtml = `
      <div class="qa-banner ${badge.status === 'invalid' ? 'qa-banner-danger' : 'qa-banner-warn'}">
        <div class="qa-banner-body">
          <div class="qa-banner-title">${renderIcon('alert-triangle', { size: 15 })} ${badge.status === 'invalid' ? 'Fix & Upgrade' : 'Upgrade'} to v2 Functionality Tree</div>
          <p class="small">${badge.status === 'invalid' ? 'Existing .handoff/qa.json has validation errors.' : 'This project uses a legacy v1 manifest. Upgrade to v2 to unlock module-scoped TIA staleness, typed CTM assertions, and comment-to-edit PRs.'}</p>
          ${errListHtml}
        </div>
        <div class="qa-banner-actions">
          <button type="button" class="btn btn-primary btn-sm" data-qa-apply-project="${escapeHtml(slug)}" data-qa-apply-mode="upgrade_v2">${renderIcon('refresh-cw', { size: 13 })} Upgrade to v2 Functionality Tree</button>
        </div>
      </div>
    `;
  } else {
    const applyCommentsLabel =
      openCommentsCount > 0 ? `Apply ${openCommentsCount} Comment${openCommentsCount === 1 ? '' : 's'} (PR)` : 'Apply Comments (PR)';
    const applyingNote =
      applyingCommentsCount > 0
        ? `<span class="qa-pill qa-pill-warn">${applyingCommentsCount} applying</span>`
        : '';
    statusBannerHtml = `
      <div class="qa-ready-bar">
        <div class="qa-ready-summary">
          <span class="qa-pill qa-pill-ok">${escapeHtml(badge.label)}</span>
          ${rollup.coveragePct !== null ? `<span class="qa-pill qa-pill-muted">Coverage ${rollup.coveragePct}%</span>` : ''}
          ${rollup.staleUnknownBase ? '<span class="qa-pill qa-pill-warn">Unknown QA Base SHA</span>' : rollup.staleModules > 0 ? `<span class="qa-pill qa-pill-warn">${rollup.staleModules} stale module${rollup.staleModules === 1 ? '' : 's'}</span>` : ''}
          ${applyingNote}
        </div>
        <div class="qa-ready-actions">
          <button type="button" class="btn btn-ghost btn-xs" data-qa-apply-project="${escapeHtml(slug)}" data-qa-apply-mode="refresh">${renderIcon('refresh-cw', { size: 12 })} Refresh Tree</button>
          <button type="button" class="btn btn-primary btn-xs" data-qa-apply-project="${escapeHtml(slug)}" data-qa-apply-mode="apply_comments" ${openCommentsCount === 0 ? 'disabled title="No open comments to apply"' : ''}>${renderIcon('sparkles', { size: 12 })} ${escapeHtml(applyCommentsLabel)}</button>
          <button type="button" class="btn btn-ghost btn-xs" data-qa-hunt-project="${escapeHtml(slug)}" ${pluginsOn ? '' : 'disabled title="QA plugins disabled"'}>${renderIcon('play', { size: 12 })} Bug Hunt</button>
        </div>
      </div>
    `;
  }

  const killSwitchHtml = !pluginsOn
    ? `<div class="qa-banner qa-banner-warn" role="status">
        ${renderIcon('alert-triangle', { size: 14 })}
        <span><strong>QA Plugins Disabled:</strong> Live bug-hunt, re-verify, and QA Composer execution are disabled by server security profile.</span>
      </div>`
    : '';

  const errorHtml = error
    ? `<div class="qa-banner qa-banner-danger" role="alert">${renderIcon('alert-triangle', { size: 14 })}<span>${escapeHtml(error)}</span></div>`
    : '';

  const filterPillsHtml = QA_TREE_FILTERS.map((f) => {
    const active = (uiState.filter || 'all') === f.id;
    return `<button type="button" class="qa-filter-pill ${active ? 'is-active' : ''}" data-qa-tree-filter="${escapeHtml(f.id)}" aria-pressed="${active ? 'true' : 'false'}">${escapeHtml(f.label)}</button>`;
  }).join('');

  const treeContentHtml =
    treeVm.modules.length > 0
      ? `<div class="qa-tree" role="tree" aria-label="Living Functionality Tree" data-qa-tree="true">
          ${treeVm.modules
            .map((mod) =>
              renderTreeNodeHtml(mod, {
                selectedNodeId,
                focusedNodeId,
                expandedIds,
                qaPluginsEnabled: pluginsOn,
              })
            )
            .join('')}
        </div>`
      : `<div class="qa-empty-card">
          ${renderIcon('flask-conical', { size: 18 })}
          <div class="qa-empty-title">${loading ? 'Loading Functionality Tree…' : treeVm.totalNodes > 0 ? 'No matching tree nodes' : 'No tree nodes available'}</div>
          <p class="muted small">${loading ? 'Fetching project QA state…' : treeVm.totalNodes > 0 ? 'Clear or adjust the search query or filter pill to view all modules.' : 'Generate or upgrade .handoff/qa.json to populate the Living Functionality Tree.'}</p>
        </div>`;

  let rightPaneHtml = '';
  if (rightTab === 'findings') {
    rightPaneHtml = renderFindingsPaneHtml({ findings, qaPluginsEnabled: pluginsOn });
  } else if (rightTab === 'chat') {
    rightPaneHtml = renderQaChatAndRunsPaneHtml({
      runs,
      liveFeed,
      allModules: treeVm.allModules,
      selectedModules: uiState.composerModules || [],
      selectedLenses: uiState.composerLenses || [],
      composerText: uiState.composerText || '',
      qaPluginsEnabled: pluginsOn,
      projectSlug: slug,
    });
  } else {
    rightPaneHtml = renderInspectorPaneHtml({
      selectedNode,
      comments,
      byNodeId: treeVm.byNodeId,
      projectSlug: slug,
    });
  }

  return `
    <div class="qa-workbench-root qa-project-root" data-qa-scope="${escapeHtml(slug)}">
      ${statusBannerHtml}
      ${killSwitchHtml}
      ${errorHtml}

      <div class="qa-workbench-grid">
        <section class="qa-tree-pane" aria-label="Functionality Tree Explorer">
          <div class="qa-tree-toolbar">
            <div class="qa-tree-search-wrap">
              <span class="qa-tree-search-icon" aria-hidden="true">${renderIcon('search', { size: 13 })}</span>
              <input
                type="search"
                class="qa-tree-search"
                data-qa-tree-search="true"
                value="${escapeHtml(uiState.search || '')}"
                placeholder="Search modules, features, routes, codePaths…"
                aria-label="Search functionality tree"
              />
            </div>
            <div class="qa-filter-pills" role="group" aria-label="Filter functionality tree">
              ${filterPillsHtml}
            </div>
          </div>
          <div class="qa-tree-scroll">
            ${treeContentHtml}
          </div>
        </section>

        <section class="qa-detail-pane" aria-label="QA Inspector, Findings, and Chat">
          <div class="qa-detail-tabs" role="tablist" aria-label="QA details tabs">
            <button type="button" class="qa-detail-tab ${rightTab === 'inspector' ? 'is-active' : ''}" role="tab" aria-selected="${rightTab === 'inspector' ? 'true' : 'false'}" data-qa-right-tab="inspector">Inspector</button>
            <button type="button" class="qa-detail-tab ${rightTab === 'findings' ? 'is-active' : ''}" role="tab" aria-selected="${rightTab === 'findings' ? 'true' : 'false'}" data-qa-right-tab="findings">
              Findings
              ${findings.length > 0 ? `<span class="qa-pill ${openBlockersCount > 0 ? 'qa-pill-danger' : 'qa-pill-muted'}">${findings.length}</span>` : ''}
            </button>
            <button type="button" class="qa-detail-tab ${rightTab === 'chat' ? 'is-active' : ''}" role="tab" aria-selected="${rightTab === 'chat' ? 'true' : 'false'}" data-qa-right-tab="chat">
              QA Chat &amp; Runs
              ${runs.length > 0 ? `<span class="qa-pill qa-pill-muted">${runs.length}</span>` : ''}
            </button>
          </div>
          <div class="qa-detail-body">
            ${rightPaneHtml}
          </div>
        </section>
      </div>
    </div>
  `;
}

/**
 * Bind delegated DOM events onto the rendered `.qa-workbench-root` element.
 * Zero inline handlers; handles W3C APG tree keyboard navigation, search/filter,
 * comments, finding triage, tree apply, bug-hunt, and QA composer dispatch.
 */
export function bindQaWorkbenchEvents(container, callbacks = {}) {
  if (!container || typeof container.addEventListener !== 'function') return;

  const root = container.querySelector('.qa-workbench-root') || container;

  root.addEventListener('click', (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;

    const refreshBtn = target.closest('[data-qa-refresh]');
    if (refreshBtn) {
      callbacks.onRefresh?.();
      return;
    }

    const openProjBtn = target.closest('[data-qa-open-project]');
    if (openProjBtn) {
      callbacks.onOpenProject?.(openProjBtn.dataset.qaOpenProject);
      return;
    }

    const applyBtn = target.closest('[data-qa-apply-mode]');
    if (applyBtn) {
      callbacks.onApplyTree?.(applyBtn.dataset.qaApplyProject, applyBtn.dataset.qaApplyMode);
      return;
    }

    const huntModBtn = target.closest('[data-qa-hunt-module]');
    if (huntModBtn) {
      e.stopPropagation();
      callbacks.onHuntModule?.(huntModBtn.dataset.qaHuntModule);
      return;
    }

    const huntProjBtn = target.closest('[data-qa-hunt-project]');
    if (huntProjBtn) {
      callbacks.onHuntProject?.(huntProjBtn.dataset.qaHuntProject);
      return;
    }

    const commentNodeBtn = target.closest('[data-qa-comment-node]');
    if (commentNodeBtn) {
      e.stopPropagation();
      callbacks.onCommentNode?.(commentNodeBtn.dataset.qaCommentNode);
      return;
    }

    const toggleNodeBtn = target.closest('[data-qa-toggle-node]');
    if (toggleNodeBtn) {
      e.stopPropagation();
      callbacks.onToggleNode?.(toggleNodeBtn.dataset.qaToggleNode);
      return;
    }

    const selectRow = target.closest('[data-qa-select-node]');
    if (selectRow) {
      callbacks.onSelectNode?.(selectRow.dataset.qaSelectNode);
      return;
    }

    const filterBtn = target.closest('[data-qa-tree-filter]');
    if (filterBtn) {
      callbacks.onFilterChange?.(filterBtn.dataset.qaTreeFilter);
      return;
    }

    const rightTabBtn = target.closest('[data-qa-right-tab]');
    if (rightTabBtn) {
      callbacks.onRightTabChange?.(rightTabBtn.dataset.qaRightTab, {
        focusFindingId: rightTabBtn.dataset.qaFocusFinding || '',
      });
      return;
    }

    const jumpNodeBtn = target.closest('[data-qa-jump-node]');
    if (jumpNodeBtn) {
      callbacks.onJumpToNode?.(jumpNodeBtn.dataset.qaJumpNode);
      return;
    }

    const openItemBtn = target.closest('[data-qa-open-item]');
    if (openItemBtn) {
      callbacks.onOpenItem?.(openItemBtn.dataset.qaOpenItem);
      return;
    }

    const deleteCommentBtn = target.closest('[data-qa-delete-comment]');
    if (deleteCommentBtn) {
      callbacks.onDeleteComment?.(deleteCommentBtn.dataset.qaDeleteComment);
      return;
    }

    const triageBtn = target.closest('[data-qa-triage-id]');
    if (triageBtn) {
      callbacks.onTriageFinding?.(triageBtn.dataset.qaTriageId, triageBtn.dataset.qaTriageAction);
      return;
    }

    const compModBtn = target.closest('[data-qa-toggle-composer-module]');
    if (compModBtn) {
      callbacks.onToggleComposerModule?.(compModBtn.dataset.qaToggleComposerModule);
      return;
    }

    const compLensBtn = target.closest('[data-qa-toggle-composer-lens]');
    if (compLensBtn) {
      callbacks.onToggleComposerLens?.(compLensBtn.dataset.qaToggleComposerLens);
    }
  });

  root.addEventListener('input', (e) => {
    const target = e.target;
    if (!target || typeof target.matches !== 'function') return;
    if (target.matches('[data-qa-tree-search]')) {
      callbacks.onSearchChange?.(target.value || '');
    } else if (target.matches('[data-qa-composer-input]')) {
      callbacks.onComposerInput?.(target.value || '');
    }
  });

  root.addEventListener('keydown', (e) => {
    const treeItem = e.target?.closest?.('[role="treeitem"][data-qa-node-id]');
    if (!treeItem) return;
    if (e.target.closest('button, input, textarea, select')) return;

    const nodeId = treeItem.dataset.qaNodeId;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      callbacks.onSelectNode?.(nodeId, { preserveFocus: true });
      return;
    }
    if (
      e.key === 'ArrowDown' ||
      e.key === 'ArrowUp' ||
      e.key === 'ArrowRight' ||
      e.key === 'ArrowLeft' ||
      e.key === 'Home' ||
      e.key === 'End' ||
      e.key === '*'
    ) {
      e.preventDefault();
      callbacks.onTreeKeydown?.(nodeId, e.key);
    }
  });

  root.addEventListener('submit', (e) => {
    const form = e.target;
    if (!form || typeof form.matches !== 'function') return;
    if (form.matches('[data-qa-comment-form]')) {
      e.preventDefault();
      const fd = new FormData(form);
      const comment = String(fd.get('comment') || '').trim();
      if (!comment) return;
      callbacks.onCreateComment?.({
        nodeId: String(fd.get('nodeId') || ''),
        nodePath: String(fd.get('nodePath') || ''),
        comment,
      });
    } else if (form.matches('[data-qa-composer-form]')) {
      e.preventDefault();
      const fd = new FormData(form);
      const prompt = String(fd.get('prompt') || '').trim();
      callbacks.onSubmitComposer?.({ prompt });
    }
  });
}
