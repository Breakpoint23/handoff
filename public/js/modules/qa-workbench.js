/**
 * Project QA Workbench & Living Functionality Tree UI Module (FEAT-096)
 *
 * Pure-ESM module with zero hard DOM globals at import time so every state helper,
 * W3C APG tree keyboard transition, coverage/staleness rollup, and HTML renderer
 * stays directly unit-testable in Node and strictly CSP-compliant (zero inline on*).
 */

import { escapeHtml, sanitizeHexColor } from './minimal-views.js';
import { renderIcon } from './icons.js';
import {
  renderBlindSpotsDrawerHtml,
  renderVisualHierarchyMapHtml,
} from './qa-tree-visuals.js';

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

export const QA_SURFACE_FILTERS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All Surfaces' }),
  Object.freeze({ id: 'ui', label: 'UI' }),
  Object.freeze({ id: 'api', label: 'API' }),
  Object.freeze({ id: 'cli', label: 'CLI' }),
  Object.freeze({ id: 'mcp', label: 'MCP' }),
  Object.freeze({ id: 'engine', label: 'Engine' }),
  Object.freeze({ id: 'security', label: 'Security' }),
]);

const DOMAIN_ORDER = ['frontend-ui', 'backend-api', 'security-ops', 'agent-engine', 'cli-mcp'];
const DOMAIN_LABELS = Object.freeze({
  'frontend-ui': 'Frontend UI',
  'backend-api': 'Backend API',
  'security-ops': 'Security & Ops',
  'agent-engine': 'Agent & QA Engine',
  'cli-mcp': 'CLI & MCP',
  general: 'General Modules',
});

function formatDomainLabel(domain) {
  const clean = String(domain || '').trim().toLowerCase() || 'general';
  if (Object.hasOwn(DOMAIN_LABELS, clean)) return DOMAIN_LABELS[clean];
  return clean
    .split(/[-_./]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ');
}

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
  const assertionNodeIds = new Set();
  let assertions = 0;
  let notTestable = 0;
  let behaviors = 0;
  let features = 0;
  let featuresWithAssertions = 0;

  for (const mod of modules) {
    const modId = String(mod?.id || '').trim();
    for (const feat of Array.isArray(mod?.features) ? mod.features : []) {
      features += 1;
      const featId = String(feat?.id || '').trim();
      let featHasAssertion = false;
      for (const beh of Array.isArray(feat?.behaviors) ? feat.behaviors : []) {
        behaviors += 1;
        const kind = String(beh?.kind || 'assertion');
        if (kind === 'assertion') {
          assertions += 1;
          featHasAssertion = true;
          const behNodeId = String(
            beh?.nodeId || (modId && featId && beh?.id ? `${modId}/${featId}/${beh.id}` : '')
          ).trim();
          if (behNodeId) assertionNodeIds.add(behNodeId);
        } else if (kind === 'not_testable') {
          notTestable += 1;
        }
      }
      if (featHasAssertion) featuresWithAssertions += 1;
    }
  }

  if (behaviors === 0 && treeSnapshot?.counts && typeof treeSnapshot.counts === 'object') {
    return {
      modules: Number(treeSnapshot.counts.modules || modules.length),
      features: Number(treeSnapshot.counts.features || features),
      featuresWithAssertions: Number(treeSnapshot.counts.features || featuresWithAssertions),
      assertions: Number(treeSnapshot.counts.assertions || 0),
      notTestable: Number(treeSnapshot.counts.notTestable || 0),
      behaviors: Number(treeSnapshot.counts.behaviors || 0),
      assertionNodeIds,
    };
  }

  return {
    modules: modules.length,
    features,
    featuresWithAssertions,
    assertions,
    notTestable,
    behaviors,
    assertionNodeIds,
  };
}

function extractExecutionTelemetry({ runs = [], latestRun = null } = {}) {
  const orderedRuns = [];
  const seenRunIds = new Set();
  const pushRun = (r) => {
    if (!r || typeof r !== 'object') return;
    const key = r.id ? String(r.id) : '';
    if (key && seenRunIds.has(key)) return;
    if (key) seenRunIds.add(key);
    orderedRuns.push(r);
  };
  for (const r of Array.isArray(runs) ? runs : []) pushRun(r);
  pushRun(latestRun);

  const byNodeId = new Map();
  let legacyExecutedJourneysCount = 0;

  for (const run of orderedRuns) {
    const matrix =
      run.coverage_matrix && typeof run.coverage_matrix === 'object' ? run.coverage_matrix : null;
    if (!matrix) continue;

    if (Array.isArray(matrix.executedBehaviors)) {
      for (const entry of matrix.executedBehaviors) {
        if (!entry || typeof entry !== 'object') continue;
        const nodeId = String(entry.nodeId ?? entry.node_id ?? '').trim();
        const status = String(entry.status || '').trim().toLowerCase();
        if (!nodeId || !['pass', 'fail', 'skipped'].includes(status)) continue;
        if (!byNodeId.has(nodeId)) {
          byNodeId.set(nodeId, {
            nodeId,
            status,
            tool: String(entry.tool || '').trim(),
            runId: String(run.id || ''),
            at: run.completed_at || run.created_at || null,
          });
        }
      }
    }

    if (legacyExecutedJourneysCount === 0) {
      if (Array.isArray(matrix.executedJourneys) && matrix.executedJourneys.length > 0) {
        legacyExecutedJourneysCount = matrix.executedJourneys.length;
      } else if (Array.isArray(matrix.tested)) {
        const execJourneys = matrix.tested.filter(
          (t) =>
            t &&
            typeof t === 'object' &&
            t.source === 'execution' &&
            String(t.id || '').startsWith('journey-')
        );
        if (execJourneys.length > 0) {
          legacyExecutedJourneysCount = execJourneys.length;
        }
      }
    }
  }

  return { byNodeId, legacyExecutedJourneysCount };
}

/**
 * Compute honest per-project QA rollup metrics:
 * 1. `completenessPct` — behavioral tree completeness from `tree_snapshot.completeness.completenessPct`.
 * 2. `verifiedPct` — strictly from executed QA runs (`coverage_matrix.executedBehaviors`, with legacy
 *    fallback to `executedJourneys` for pre-FEAT-102 runs). Untested trees ALWAYS report `0% (Untested)`.
 */
export function computeProjectQaRollup(entry = {}) {
  const state = entry?.state || null;
  const latestRun = entry?.latestRun || null;
  const runs = Array.isArray(entry?.runs) ? entry.runs : [];
  const counts = entry?.counts || {};
  const staleness = entry?.staleness || null;
  const badge = normalizeQaOnboardingBadge(entry?.onboardingStatus, state);

  const treeCounts = countTreeBehaviors(state?.tree_snapshot);
  const completenessObj =
    state?.tree_snapshot?.completeness && typeof state.tree_snapshot.completeness === 'object'
      ? state.tree_snapshot.completeness
      : null;
  const completenessPct =
    completenessObj && Number.isFinite(Number(completenessObj.completenessPct))
      ? clampPercent(completenessObj.completenessPct)
      : null;
  const blindSpotCount = completenessObj ? Number(completenessObj.blindSpotCount || 0) : 0;

  const execTelemetry = extractExecutionTelemetry({ runs, latestRun });
  let verifiedPct = 0;
  let verifiedCount = 0;
  let totalAssertions = treeCounts.assertions;
  let verificationSource = 'untested';

  if (execTelemetry.byNodeId.size > 0) {
    verificationSource = 'executed_behaviors';
    if (treeCounts.assertionNodeIds.size > 0) {
      totalAssertions = treeCounts.assertionNodeIds.size;
      for (const nodeId of treeCounts.assertionNodeIds) {
        if (execTelemetry.byNodeId.get(nodeId)?.status === 'pass') {
          verifiedCount += 1;
        }
      }
    } else {
      for (const rec of execTelemetry.byNodeId.values()) {
        if (rec.status === 'pass') verifiedCount += 1;
      }
      if (totalAssertions <= 0) totalAssertions = execTelemetry.byNodeId.size;
    }
    verifiedPct =
      totalAssertions > 0 ? clampPercent((verifiedCount / totalAssertions) * 100) : 0;
  } else if (execTelemetry.legacyExecutedJourneysCount > 0) {
    verificationSource = 'legacy_journeys';
    verifiedCount = execTelemetry.legacyExecutedJourneysCount;
    const covSummary =
      latestRun?.coverage_summary && typeof latestRun.coverage_summary === 'object'
        ? latestRun.coverage_summary
        : null;
    const legacyDenom =
      treeCounts.featuresWithAssertions > 0
        ? Math.max(verifiedCount, treeCounts.featuresWithAssertions)
        : treeCounts.features > 0
          ? Math.max(verifiedCount, treeCounts.features)
          : Math.max(
              verifiedCount,
              Number(covSummary?.testedCount || 0) + Number(covSummary?.notTestableCount || 0)
            );
    verifiedPct = legacyDenom > 0 ? clampPercent((verifiedCount / legacyDenom) * 100) : 0;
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
    completenessPct,
    blindSpotCount,
    verifiedPct,
    verifiedCount,
    totalAssertions,
    verificationSource,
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

function indexDanglingTestRefs(danglingTestRefs = []) {
  const byNode = new Map();
  const byModule = new Map();
  const push = (map, key, item) => {
    if (!key) return;
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  };
  for (const d of Array.isArray(danglingTestRefs) ? danglingTestRefs : []) {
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
    node.domain,
    node.surface,
    node.kind,
    node.partition,
    node.severity,
    node.risk,
    node.expected,
    ...(Array.isArray(node.steps) ? node.steps : []),
    ...(Array.isArray(node.testRefs) ? node.testRefs : []),
    ...(Array.isArray(node.routes) ? node.routes : []),
    ...(Array.isArray(node.codePaths) ? node.codePaths : []),
    ...(Array.isArray(node.lenses) ? node.lenses : []),
  ];
  return fields.some((val) => String(val || '').toLowerCase().includes(queryLower));
}

function matchesFilterPill(node, filterId) {
  if (!filterId || filterId === 'all') return true;
  if (filterId === 'failing') {
    return (
      node.failingCount > 0 ||
      node.executionStatus === 'fail' ||
      Number(node.failingExecutionCount || 0) > 0
    );
  }
  if (filterId === 'stale') return Boolean(node.isStale);
  if (filterId === 'untested') return Boolean(node.isUntested);
  if (filterId === 'not_testable') return Boolean(node.isNotTestable);
  if (filterId === 'commented') return node.commentCounts.total > 0;
  return true;
}

function matchesSurfaceFilter(node, surfaceId) {
  if (!surfaceId || surfaceId === 'all') return true;
  return String(node.surface || '').toLowerCase() === surfaceId;
}

function groupModulesByDomain(modules = []) {
  const map = new Map();
  for (const mod of modules) {
    const domain = String(mod.domain || '').trim().toLowerCase() || 'general';
    if (!map.has(domain)) map.set(domain, []);
    map.get(domain).push(mod);
  }

  const keys = [...map.keys()].sort((a, b) => {
    const ia = DOMAIN_ORDER.indexOf(a);
    const ib = DOMAIN_ORDER.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });

  return keys.map((domain) => ({
    domain,
    label: formatDomainLabel(domain),
    modules: map.get(domain),
  }));
}

/**
 * Build the normalized Functionality Tree view model with per-node verification telemetry,
 * staleness, domain/surface metadata, steps/expected/testRefs, findings, comments,
 * dangling paths/testRefs, search query, status filter, and surface filter preservation.
 */
export function buildFunctionalityTreeViewModel({
  treeSnapshot = null,
  staleness = null,
  findings = [],
  comments = [],
  danglingCodePaths = [],
  latestRun = null,
  runs = [],
  state = null,
  query = '',
  filter = 'all',
  surface = 'all',
} = {}) {
  const rawModules = Array.isArray(treeSnapshot?.modules) ? treeSnapshot.modules : [];
  const queryLower = String(query || '').trim().toLowerCase();
  const activeFilter = QA_TREE_FILTERS.some((f) => f.id === filter) ? filter : 'all';
  const activeSurface = QA_SURFACE_FILTERS.some((s) => s.id === surface) ? surface : 'all';

  const findingsIdx = indexFindingsByNode(findings);
  const commentsByNode = indexCommentsByNode(comments);
  const danglingIdx = indexDanglingPaths(danglingCodePaths);
  const danglingTestRefsIdx = indexDanglingTestRefs(treeSnapshot?.danglingTestRefs || []);
  const execTelemetry = extractExecutionTelemetry({ runs, latestRun });
  const hasPerBehaviorTelemetry = execTelemetry.byNodeId.size > 0;

  const shallowByModule = new Map();
  for (const s of Array.isArray(treeSnapshot?.completeness?.shallowCatchAllModules)
    ? treeSnapshot.completeness.shallowCatchAllModules
    : []) {
    if (s && s.moduleId) shallowByModule.set(String(s.moduleId), s);
  }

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
    const modDomain = String(rawMod.domain || '').trim().toLowerCase() || 'general';
    const modSurface = String(rawMod.surface || '').trim().toLowerCase();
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
    const modIsUntestedFallback = !modHasRunCoverage;

    const modDirectFindings = dedupeById([
      ...(findingsIdx.byNode.get(modNodeId) || []),
      ...(findingsIdx.byModule.get(modId) || []),
    ]);
    const modDirectComments = commentsByNode.get(modNodeId) || [];
    const modDangling = dedupeById([
      ...(danglingIdx.byNode.get(modNodeId) || []),
      ...(danglingIdx.byModule.get(modId) || []),
    ]);
    const modDanglingTestRefs = dedupeById(danglingTestRefsIdx.byModule.get(modId) || []);

    const features = [];
    let modAssertions = 0;
    let modNotTestable = 0;
    let modBehaviors = 0;
    let modVerifiedCount = 0;
    let modFailingExecCount = 0;
    let modCommentList = [...modDirectComments];

    for (const rawFeat of Array.isArray(rawMod.features) ? rawMod.features : []) {
      if (!rawFeat || typeof rawFeat !== 'object') continue;
      const featId = String(rawFeat.id || '').trim();
      if (!featId) continue;
      const featNodeId = String(rawFeat.nodeId || `${modId}/${featId}`);
      const featSurface = String(rawFeat.effectiveSurface || rawFeat.surface || modSurface || '')
        .trim()
        .toLowerCase();
      const featRoutes = [];
      if (rawFeat.route) featRoutes.push(rawFeat.route);
      for (const r of Array.isArray(rawFeat.routes) ? rawFeat.routes : []) {
        if (r && !featRoutes.includes(r)) featRoutes.push(r);
      }

      const featSteps = Array.isArray(rawFeat.steps) ? rawFeat.steps : [];
      const featExpected = String(rawFeat.expected || '').trim();
      const featTestRefs = Array.isArray(rawFeat.testRefs) ? rawFeat.testRefs : [];
      const featDirectComments = commentsByNode.get(featNodeId) || [];
      const featDangling = danglingIdx.byNode.get(featNodeId) || [];
      const featDirectDanglingTests = danglingTestRefsIdx.byNode.get(featNodeId) || [];
      const featDirectFindings = dedupeById([
        ...(findingsIdx.byNode.get(featNodeId) || []),
        ...(findingsIdx.byFeature.get(featNodeId) || []),
      ]);

      const behaviors = [];
      let featAssertions = 0;
      let featNotTestable = 0;
      let featVerifiedCount = 0;
      let featFailingExecCount = 0;
      let featCommentsAgg = [...featDirectComments];
      let featFindingsAgg = [...featDirectFindings];
      let featDanglingTestsAgg = [...featDirectDanglingTests];

      for (const rawBeh of Array.isArray(rawFeat.behaviors) ? rawFeat.behaviors : []) {
        if (!rawBeh || typeof rawBeh !== 'object') continue;
        const behId = String(rawBeh.id || '').trim();
        if (!behId) continue;
        const behNodeId = String(rawBeh.nodeId || `${modId}/${featId}/${behId}`);
        const kind = String(rawBeh.kind || 'assertion');
        const behSurface = String(
          rawBeh.effectiveSurface || rawBeh.surface || featSurface || modSurface || ''
        )
          .trim()
          .toLowerCase();
        const behFindings = dedupeById(findingsIdx.byNode.get(behNodeId) || []);
        const behActiveFailing = behFindings.filter((f) => ACTIVE_FINDING_STATUSES.has(f.status));
        const behComments = commentsByNode.get(behNodeId) || [];
        const behSteps = Array.isArray(rawBeh.steps) ? rawBeh.steps : [];
        const behExpected = String(rawBeh.expected || '').trim();
        const behTestRefs = Array.isArray(rawBeh.testRefs) ? rawBeh.testRefs : [];
        const behDanglingTests = danglingTestRefsIdx.byNode.get(behNodeId) || [];

        const execRec = execTelemetry.byNodeId.get(behNodeId) || null;
        const executionStatus = execRec ? execRec.status : 'untested';
        const executionTool = execRec ? execRec.tool : '';

        if (kind === 'assertion') {
          featAssertions += 1;
          if (executionStatus === 'pass') featVerifiedCount += 1;
        }
        if (executionStatus === 'fail') featFailingExecCount += 1;
        if (kind === 'not_testable') featNotTestable += 1;

        const behIsUntested = hasPerBehaviorTelemetry
          ? kind === 'assertion' && executionStatus !== 'pass' && executionStatus !== 'fail'
          : kind === 'assertion' && modIsUntestedFallback;

        const behNode = {
          nodeId: behNodeId,
          id: behId,
          level: 3,
          parentId: featNodeId,
          moduleId: modId,
          featureId: featId,
          domain: modDomain,
          surface: behSurface,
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
          steps: behSteps,
          expected: behExpected,
          testRefs: behTestRefs,
          hasUnitTests: behTestRefs.length > 0,
          danglingTestRefs: behDanglingTests,
          executionStatus,
          executionTool,
          staleStatus,
          isStale: modIsStale,
          changedPaths: modChangedPaths,
          isUntested: behIsUntested,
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
        featDanglingTestsAgg.push(...behDanglingTests);
      }

      featFindingsAgg = dedupeById(featFindingsAgg);
      featDanglingTestsAgg = dedupeById(featDanglingTestsAgg);
      const featActiveFailing = featFindingsAgg.filter((f) =>
        ACTIVE_FINDING_STATUSES.has(f.status)
      );
      const featVerifiedPct =
        featAssertions > 0 ? clampPercent((featVerifiedCount / featAssertions) * 100) : 0;
      const featIsUntested = hasPerBehaviorTelemetry
        ? featAssertions > 0 && featVerifiedCount === 0 && featFailingExecCount === 0
        : modIsUntestedFallback && featAssertions > 0;

      const featNode = {
        nodeId: featNodeId,
        id: featId,
        level: 2,
        parentId: modNodeId,
        moduleId: modId,
        featureId: featId,
        domain: modDomain,
        surface: featSurface,
        name: String(rawFeat.name || featId),
        title: String(rawFeat.name || featId),
        description: String(rawFeat.description || ''),
        kind: 'feature',
        risk: String(rawFeat.risk || rawMod.risk || 'medium'),
        routes: featRoutes.length > 0 ? featRoutes : Array.isArray(rawMod.routes) ? rawMod.routes : [],
        codePaths: Array.isArray(rawFeat.codePaths) ? rawFeat.codePaths : [],
        lenses: Array.isArray(rawMod.lenses) ? rawMod.lenses : [],
        steps: featSteps,
        expected: featExpected,
        testRefs: featTestRefs,
        hasUnitTests: featTestRefs.length > 0 || behaviors.some((b) => b.hasUnitTests),
        danglingTestRefs: featDanglingTestsAgg,
        staleStatus,
        isStale: modIsStale,
        changedPaths: modChangedPaths,
        isUntested: featIsUntested,
        isNotTestable: featNotTestable > 0 && featAssertions === 0,
        verifiedPct: featVerifiedPct,
        verifiedCount: featVerifiedCount,
        failingExecutionCount: featFailingExecCount,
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
      modVerifiedCount += featVerifiedCount;
      modFailingExecCount += featFailingExecCount;
      modCommentList.push(...featCommentsAgg);
    }

    const modAllFindings = dedupeById([
      ...modDirectFindings,
      ...features.flatMap((f) => f.findings),
    ]);
    const modActiveFailing = modAllFindings.filter((f) => ACTIVE_FINDING_STATUSES.has(f.status));
    const modVerifiedPct =
      modAssertions > 0 ? clampPercent((modVerifiedCount / modAssertions) * 100) : 0;
    const modIsUntested = hasPerBehaviorTelemetry
      ? modAssertions > 0 && modVerifiedCount === 0 && modFailingExecCount === 0
      : modIsUntestedFallback;

    const modNode = {
      nodeId: modNodeId,
      id: modId,
      level: 1,
      parentId: null,
      moduleId: modId,
      domain: modDomain,
      surface: modSurface,
      name: String(rawMod.name || modId),
      title: String(rawMod.name || modId),
      description: String(rawMod.description || ''),
      kind: 'module',
      risk: String(rawMod.risk || 'medium'),
      routes: Array.isArray(rawMod.routes) ? rawMod.routes : [],
      codePaths: Array.isArray(rawMod.codePaths) ? rawMod.codePaths : [],
      lenses: Array.isArray(rawMod.lenses) ? rawMod.lenses : [],
      shallowWarning: shallowByModule.get(modId) || null,
      hasUnitTests: features.some((f) => f.hasUnitTests),
      danglingTestRefs: modDanglingTestRefs,
      staleStatus,
      isStale: modIsStale,
      staleUnknownBase: staleStatus === 'stale_unknown_base',
      changedPaths: modChangedPaths,
      isUntested: modIsUntested,
      isNotTestable: modNotTestable > 0 && modAssertions === 0,
      verifiedPct: modVerifiedPct,
      verifiedCount: modVerifiedCount,
      failingExecutionCount: modFailingExecCount,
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

  // Recursive search + status filter + surface filter preserving ancestor chain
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
    const selfSurfaceMatch = matchesSurfaceFilter(node, activeSurface);
    const keepSelf =
      filteredChildren.length > 0 || (effectiveQueryMatch && selfFilterMatch && selfSurfaceMatch);
    if (!keepSelf) return null;
    visibleCount += 1;
    return {
      ...node,
      children: filteredChildren,
    };
  };

  const filteredModules = [];
  for (const mod of fullModules) {
    const kept = filterNode(mod, false);
    if (kept) filteredModules.push(kept);
  }

  const domainGroups = groupModulesByDomain(filteredModules);
  const modules = domainGroups.flatMap((g) => g.modules);

  const summary = {
    totalModules: fullModules.length,
    staleModules: fullModules.filter((m) => m.isStale).length,
    failingModules: fullModules.filter((m) => m.failingCount > 0 || m.failingExecutionCount > 0).length,
    commentedModules: fullModules.filter((m) => m.commentCounts.total > 0).length,
    staleUnknownBase: staleUnknownBaseGlobal,
  };

  return {
    modules,
    allModules: fullModules,
    domainGroups,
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
              const compLabel = r.completenessPct === null ? '—' : `${r.completenessPct}%`;
              const compBarWidth = r.completenessPct === null ? 0 : r.completenessPct;
              const verifiedLabel =
                r.verificationSource === 'untested' ? '0% (Untested)' : `${r.verifiedPct}%`;
              const verifiedBarWidth = r.verifiedPct;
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
                      <span class="qa-metric-label">Tree Completeness</span>
                      <div class="qa-cov-inline">
                        <span class="qa-metric-value">${compLabel}</span>
                        <span class="qa-cov-track" aria-hidden="true"><span class="qa-cov-fill" style="width:${compBarWidth}%"></span></span>
                      </div>
                    </div>
                    <div class="qa-metric-cell">
                      <span class="qa-metric-label">QA Verified</span>
                      <div class="qa-cov-inline">
                        <span class="qa-metric-value ${r.verificationSource === 'untested' ? 'muted' : ''}">${verifiedLabel}</span>
                        <span class="qa-cov-track" aria-hidden="true"><span class="qa-cov-fill qa-cov-fill-verified" style="width:${verifiedBarWidth}%"></span></span>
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

function renderBehaviorExecutionBadge(beh) {
  if (beh.failingCount > 0 || beh.executionStatus === 'fail') {
    return '<span class="qa-pill qa-pill-danger">✗ Failing</span>';
  }
  if (beh.executionStatus === 'pass') {
    const toolAttr = beh.executionTool ? ` title="Verified via ${escapeHtml(beh.executionTool)}"` : '';
    return `<span class="qa-pill qa-pill-ok"${toolAttr}>✓ Verified</span>`;
  }
  if (String(beh.kind || 'assertion') === 'assertion') {
    return '<span class="qa-pill qa-pill-muted">○ Untested</span>';
  }
  return '';
}

function renderBehaviorBadges(beh) {
  const kind = String(beh.kind || 'assertion');
  const execBadge = renderBehaviorExecutionBadge(beh);
  const unitBadge =
    Array.isArray(beh.testRefs) && beh.testRefs.length > 0
      ? `<span class="qa-pill qa-pill-accent" title="Unit tests: ${escapeHtml(beh.testRefs.join(', '))}">🧪 Unit</span>`
      : '';
  const surfaceBadge = beh.surface
    ? `<span class="qa-pill qa-pill-muted">${escapeHtml(beh.surface)}</span>`
    : '';

  if (kind === 'assertion') {
    const sevClass = beh.severity === 'blocker' ? 'qa-pill-danger' : 'qa-pill-warn';
    return `
      ${execBadge}
      ${unitBadge}
      ${surfaceBadge}
      <span class="qa-pill qa-pill-accent">assertion</span>
      <span class="qa-pill qa-pill-muted">${escapeHtml(beh.partition || 'happy')}</span>
      <span class="qa-pill ${sevClass}">${escapeHtml(beh.severity || 'blocker')}</span>
    `;
  }
  if (kind === 'intended_behavior') {
    return `${execBadge}${unitBadge}${surfaceBadge}<span class="qa-pill qa-pill-ok">intended_behavior</span>`;
  }
  if (kind === 'stubbed') {
    return `${unitBadge}${surfaceBadge}<span class="qa-pill qa-pill-muted">stubbed</span>`;
  }
  return `${unitBadge}${surfaceBadge}<span class="qa-pill qa-pill-warn">not_testable</span>`;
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
    const verifiedLabel =
      node.verifiedCount > 0 || node.failingExecutionCount > 0
        ? `Verified ${node.verifiedPct}%`
        : '0% (Untested)';
    const riskClass =
      node.risk === 'high' ? 'qa-pill-danger' : node.risk === 'low' ? 'qa-pill-muted' : 'qa-pill-warn';
    const surfacePill = node.surface
      ? `<span class="qa-pill qa-pill-accent">${escapeHtml(node.surface)}</span>`
      : '';
    const shallowPill = node.shallowWarning
      ? '<span class="qa-pill qa-pill-warn" title="Catch-all / shallow module flagged by completeness auditor">Shallow</span>'
      : '';
    const failingPill =
      node.failingCount > 0
        ? `<span class="qa-pill qa-pill-danger">${node.failingCount} failing</span>`
        : '';
    const danglingTotal =
      (node.danglingCodePaths?.length || 0) + (node.danglingTestRefs?.length || 0);
    const danglingPill =
      danglingTotal > 0
        ? `<span class="qa-pill qa-pill-warn" title="Dangling codePaths or testRefs detected">${danglingTotal} dangling</span>`
        : '';
    const commentPill =
      node.commentCounts.total > 0
        ? `<span class="qa-pill qa-pill-accent">${node.commentCounts.total} note${node.commentCounts.total === 1 ? '' : 's'}</span>`
        : '';

    metaHtml = `
      ${surfacePill}
      <span class="qa-pill ${riskClass}">${escapeHtml(node.risk)}</span>
      ${stalePill}
      ${shallowPill}
      <span class="qa-tree-cov">${escapeHtml(verifiedLabel)}</span>
      ${failingPill}
      ${danglingPill}
      ${commentPill}
    `;
    actionsHtml = `
      <button type="button" class="btn btn-ghost btn-xs qa-tree-action" data-qa-deepen-module="${escapeHtml(node.id)}" tabindex="-1" title="Deepen this module's behaviors via PR">${renderIcon('sparkles', { size: 11 })} Deepen Module</button>
      <button type="button" class="btn btn-ghost btn-xs qa-tree-action" data-qa-hunt-module="${escapeHtml(node.id)}" tabindex="-1" ${qaPluginsEnabled ? '' : 'disabled '}title="${qaPluginsEnabled ? 'Run module-scoped Bug Hunt' : 'QA plugins disabled'}">${renderIcon('play', { size: 11 })} Hunt Module</button>
      <button type="button" class="btn btn-ghost btn-xs qa-tree-action" data-qa-comment-node="${escapeHtml(node.nodeId)}" tabindex="-1" title="Comment on this module">${renderIcon('message-square', { size: 11 })} Comment</button>
    `;
  } else if (node.level === 2) {
    const surfaceTag = node.surface
      ? `<span class="qa-pill qa-pill-muted">${escapeHtml(node.surface)}</span>`
      : '';
    const routeTag = node.routes[0] ? `<code class="qa-inline-code">${escapeHtml(node.routes[0])}</code>` : '';
    const verifiedBadge =
      node.verifiedCount > 0
        ? `<span class="qa-pill qa-pill-ok">✓ ${node.verifiedCount}/${node.assertionsCount || node.verifiedCount}</span>`
        : '';
    const unitBadge = node.hasUnitTests ? '<span class="qa-pill qa-pill-accent">🧪 Unit</span>' : '';
    const failingPill =
      node.failingCount > 0
        ? `<span class="qa-pill qa-pill-danger">${node.failingCount} failing</span>`
        : '';
    const commentPill =
      node.commentCounts.total > 0
        ? `<span class="qa-pill qa-pill-accent">${node.commentCounts.total}</span>`
        : '';
    metaHtml = `
      ${surfaceTag}
      ${routeTag}
      ${verifiedBadge}
      ${unitBadge}
      ${failingPill}
      ${commentPill}
    `;
    actionsHtml = `
      <button type="button" class="btn btn-ghost btn-xs qa-tree-action" data-qa-hunt-feature="${escapeHtml(node.nodeId)}" tabindex="-1" ${qaPluginsEnabled ? '' : 'disabled '}title="${qaPluginsEnabled ? 'Run feature-scoped Bug Hunt' : 'QA plugins disabled'}">${renderIcon('play', { size: 11 })} Hunt Feature</button>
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

function renderInspectorPaneHtml({
  selectedNode,
  comments,
  byNodeId = null,
  projectSlug,
  qaPluginsEnabled = true,
}) {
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

  const inspectorActionsHtml =
    selectedNode?.level === 1
      ? `<div class="qa-inspector-actions">
          <button type="button" class="btn btn-ghost btn-xs" data-qa-deepen-module="${escapeHtml(selectedNode.id)}">${renderIcon('sparkles', { size: 11 })} Deepen Module</button>
          <button type="button" class="btn btn-ghost btn-xs" data-qa-hunt-module="${escapeHtml(selectedNode.id)}" ${qaPluginsEnabled ? '' : 'disabled title="QA plugins disabled"'}>${renderIcon('play', { size: 11 })} Hunt Module</button>
        </div>`
      : selectedNode?.level === 2
        ? `<div class="qa-inspector-actions">
            <button type="button" class="btn btn-ghost btn-xs" data-qa-hunt-feature="${escapeHtml(selectedNode.nodeId)}" ${qaPluginsEnabled ? '' : 'disabled title="QA plugins disabled"'}>${renderIcon('play', { size: 11 })} Hunt Feature</button>
          </div>`
        : '';

  const shallowWarningHtml =
    selectedNode?.shallowWarning
      ? `<div class="qa-inline-alert qa-inline-alert-warn">
          ${renderIcon('alert-triangle', { size: 14 })}
          <div class="qa-inline-alert-body">
            <strong>Shallow / Catch-All Module Warning:</strong>
            Covers ${Number(selectedNode.shallowWarning.resolvedFileCount || 0)} source files with only ${Number(selectedNode.shallowWarning.behaviorCount || 0)} behavior(s).
            ${Array.isArray(selectedNode.shallowWarning.uncoveredDirectories) && selectedNode.shallowWarning.uncoveredDirectories.length > 0 ? `Uncovered dirs: <code>${escapeHtml(selectedNode.shallowWarning.uncoveredDirectories.join(', '))}</code>.` : ''}
            <button type="button" class="btn btn-ghost btn-xs" data-qa-deepen-module="${escapeHtml(selectedNode.id)}">${renderIcon('sparkles', { size: 11 })} Deepen Module</button>
          </div>
        </div>`
      : '';

  let verificationHtml = '';
  if (selectedNode) {
    if (selectedNode.level === 3) {
      const execStatus = selectedNode.executionStatus || 'untested';
      const statusBadge =
        selectedNode.failingCount > 0 || execStatus === 'fail'
          ? '<span class="qa-pill qa-pill-danger">✗ Failing</span>'
          : execStatus === 'pass'
            ? '<span class="qa-pill qa-pill-ok">✓ Verified</span>'
            : '<span class="qa-pill qa-pill-muted">○ Untested</span>';
      verificationHtml = `<div class="qa-inspector-section">
        <div class="qa-inspector-heading">Execution Verification</div>
        <div class="qa-chip-list">
          ${statusBadge}
          ${selectedNode.executionTool ? `<code class="qa-code-chip">${escapeHtml(selectedNode.executionTool)}</code>` : '<span class="muted small">No executed QA run recorded for this behavior yet.</span>'}
        </div>
      </div>`;
    } else {
      const vLabel =
        selectedNode.verifiedCount > 0 || selectedNode.failingExecutionCount > 0
          ? `${selectedNode.verifiedCount}/${selectedNode.assertionsCount || selectedNode.verifiedCount} assertions verified (${selectedNode.verifiedPct}%)`
          : '0% (Untested) — no executed QA behaviors recorded yet';
      verificationHtml = `<div class="qa-inspector-section">
        <div class="qa-inspector-heading">Execution Verification</div>
        <p class="muted small">${escapeHtml(vLabel)}</p>
      </div>`;
    }
  }

  const stepsHtml =
    selectedNode && Array.isArray(selectedNode.steps) && selectedNode.steps.length > 0
      ? `<div class="qa-inspector-section">
          <div class="qa-inspector-heading">Behavioral Steps</div>
          <ol class="qa-steps-list">
            ${selectedNode.steps.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}
          </ol>
        </div>`
      : '';

  const expectedHtml =
    selectedNode?.expected
      ? `<div class="qa-inspector-section">
          <div class="qa-inspector-heading">Expected Outcome</div>
          <p class="qa-inspector-expected">${escapeHtml(selectedNode.expected)}</p>
        </div>`
      : '';

  const testRefsHtml =
    selectedNode && Array.isArray(selectedNode.testRefs) && selectedNode.testRefs.length > 0
      ? `<div class="qa-inspector-section">
          <div class="qa-inspector-heading">${renderIcon('flask-conical', { size: 12 })} Unit / Integration Test Refs (${selectedNode.testRefs.length})</div>
          <div class="qa-chip-list">${selectedNode.testRefs.map((tr) => `<code class="qa-code-chip">${escapeHtml(tr)}</code>`).join('')}</div>
        </div>`
      : '';

  const danglingTestRefsHtml =
    selectedNode && Array.isArray(selectedNode.danglingTestRefs) && selectedNode.danglingTestRefs.length > 0
      ? `<div class="qa-inspector-section">
          <div class="qa-inspector-heading qa-text-warn">${renderIcon('alert-triangle', { size: 13 })} Dangling Test Refs (${selectedNode.danglingTestRefs.length})</div>
          <ul class="qa-path-list">
            ${selectedNode.danglingTestRefs
              .map(
                (d) =>
                  `<li><code>${escapeHtml(d.testRef || d.test_ref || '')}</code> — <span class="muted small">${escapeHtml(d.detail || d.reason || 'missing')}</span></li>`
              )
              .join('')}
          </ul>
        </div>`
      : '';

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
        <div class="qa-inspector-head-badges">
          ${selectedNode?.surface ? `<span class="qa-pill qa-pill-accent">${escapeHtml(selectedNode.surface)}</span>` : ''}
          ${selectedNode?.domain ? `<span class="qa-pill qa-pill-muted">${escapeHtml(formatDomainLabel(selectedNode.domain))}</span>` : ''}
          ${selectedNode ? `<span class="qa-pill qa-pill-muted">${escapeHtml(selectedNode.kind)}</span>` : ''}
        </div>
      </div>

      ${inspectorActionsHtml}
      ${shallowWarningHtml}
      ${selectedNode?.description ? `<p class="qa-inspector-desc">${escapeHtml(selectedNode.description)}</p>` : ''}

      ${
        selectedNode
          ? `
        ${verificationHtml}
        ${stepsHtml}
        ${expectedHtml}
        ${testRefsHtml}
        ${danglingTestRefsHtml}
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
          : '<p class="muted small">Select any Module, Feature, or Behavior node in the tree to inspect its steps, expected outcome, testRefs, codePaths, routes, staleness, and linked findings.</p>'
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
    runs,
    state,
    query: uiState.search || '',
    filter: uiState.filter || 'all',
    surface: uiState.surfaceFilter || 'all',
  });

  const viewMode = uiState.viewMode === 'visual-map' ? 'visual-map' : 'outline';
  const activeSurface = QA_SURFACE_FILTERS.some((s) => s.id === uiState.surfaceFilter)
    ? uiState.surfaceFilter
    : 'all';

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
    runs,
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
    const completenessPill =
      rollup.completenessPct !== null
        ? `<span class="qa-pill ${rollup.completenessPct >= 80 ? 'qa-pill-ok' : rollup.completenessPct >= 50 ? 'qa-pill-warn' : 'qa-pill-danger'}">Tree Completeness ${rollup.completenessPct}%</span>`
        : '';
    const verifiedText =
      rollup.verificationSource === 'untested'
        ? 'QA Verified 0% (Untested)'
        : `QA Verified ${rollup.verifiedPct}%`;
    const verifiedTone =
      rollup.verificationSource === 'untested'
        ? 'qa-pill-muted'
        : rollup.verifiedPct >= 80
          ? 'qa-pill-ok'
          : 'qa-pill-warn';
    statusBannerHtml = `
      <div class="qa-ready-bar">
        <div class="qa-ready-summary">
          <span class="qa-pill qa-pill-ok">${escapeHtml(badge.label)}</span>
          ${completenessPill}
          <span class="qa-pill ${verifiedTone}">${escapeHtml(verifiedText)}</span>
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

  const blindSpotsHtml = renderBlindSpotsDrawerHtml({
    completeness: state?.tree_snapshot?.completeness || null,
    open: Boolean(uiState.blindSpotsOpen),
    projectSlug: slug,
  });

  const filterPillsHtml = QA_TREE_FILTERS.map((f) => {
    const active = (uiState.filter || 'all') === f.id;
    return `<button type="button" class="qa-filter-pill ${active ? 'is-active' : ''}" data-qa-tree-filter="${escapeHtml(f.id)}" aria-pressed="${active ? 'true' : 'false'}">${escapeHtml(f.label)}</button>`;
  }).join('');

  const surfacePillsHtml = QA_SURFACE_FILTERS.map((s) => {
    const active = activeSurface === s.id;
    return `<button type="button" class="qa-filter-pill qa-surface-pill ${active ? 'is-active' : ''}" data-qa-surface-filter="${escapeHtml(s.id)}" aria-pressed="${active ? 'true' : 'false'}">${escapeHtml(s.label)}</button>`;
  }).join('');

  const showDomainHeaders =
    treeVm.domainGroups.length > 1 ||
    (treeVm.domainGroups.length === 1 && treeVm.domainGroups[0].domain !== 'general');

  const outlineTreeHtml =
    treeVm.modules.length > 0
      ? `<div class="qa-tree" role="tree" aria-label="Living Functionality Tree" data-qa-tree="true">
          ${treeVm.domainGroups
            .map((group) => {
              const headerHtml = showDomainHeaders
                ? `<div class="qa-domain-group-header" data-qa-domain-header="${escapeHtml(group.domain)}">
                    <span>${escapeHtml(group.label)}</span>
                    <span class="qa-pill qa-pill-muted">${group.modules.length}</span>
                  </div>`
                : '';
              const nodesHtml = group.modules
                .map((mod) =>
                  renderTreeNodeHtml(mod, {
                    selectedNodeId,
                    focusedNodeId,
                    expandedIds,
                    qaPluginsEnabled: pluginsOn,
                  })
                )
                .join('');
              return `${headerHtml}${nodesHtml}`;
            })
            .join('')}
        </div>`
      : `<div class="qa-empty-card">
          ${renderIcon('flask-conical', { size: 18 })}
          <div class="qa-empty-title">${loading ? 'Loading Functionality Tree…' : treeVm.totalNodes > 0 ? 'No matching tree nodes' : 'No tree nodes available'}</div>
          <p class="muted small">${loading ? 'Fetching project QA state…' : treeVm.totalNodes > 0 ? 'Clear or adjust the search query, status filter, or surface filter to view all modules.' : 'Generate or upgrade .handoff/qa.json to populate the Living Functionality Tree.'}</p>
        </div>`;

  const treeContentHtml =
    viewMode === 'visual-map' && treeVm.modules.length > 0
      ? renderVisualHierarchyMapHtml({
          domainGroups: treeVm.domainGroups,
          selectedNodeId,
          qaPluginsEnabled: pluginsOn,
        })
      : outlineTreeHtml;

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
      qaPluginsEnabled: pluginsOn,
    });
  }

  return `
    <div class="qa-workbench-root qa-project-root" data-qa-scope="${escapeHtml(slug)}">
      ${statusBannerHtml}
      ${killSwitchHtml}
      ${errorHtml}
      ${blindSpotsHtml}

      <div class="qa-workbench-grid">
        <section class="qa-tree-pane" aria-label="Functionality Tree Explorer">
          <div class="qa-tree-toolbar">
            <div class="qa-tree-toolbar-top">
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
              <div class="qa-tree-view-controls">
                <div class="qa-view-toggle" role="group" aria-label="Functionality tree view mode">
                  <button type="button" class="qa-view-toggle-btn ${viewMode === 'outline' ? 'is-active' : ''}" data-qa-view-mode="outline" aria-pressed="${viewMode === 'outline' ? 'true' : 'false'}">Outline</button>
                  <button type="button" class="qa-view-toggle-btn ${viewMode === 'visual-map' ? 'is-active' : ''}" data-qa-view-mode="visual-map" aria-pressed="${viewMode === 'visual-map' ? 'true' : 'false'}">${renderIcon('map', { size: 12 })} Visual Map</button>
                </div>
                ${
                  viewMode === 'outline'
                    ? `<button type="button" class="btn btn-ghost btn-xs" data-qa-expand-all="true" title="Expand all modules and features">Expand All</button>
                       <button type="button" class="btn btn-ghost btn-xs" data-qa-collapse-all="true" title="Collapse all modules">Collapse All</button>`
                    : ''
                }
              </div>
            </div>
            <div class="qa-filter-pills" role="group" aria-label="Filter functionality tree by status">
              ${filterPillsHtml}
            </div>
            <div class="qa-filter-pills qa-surface-pills" role="group" aria-label="Filter functionality tree by surface">
              ${surfacePillsHtml}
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

    const huntFeatBtn = target.closest('[data-qa-hunt-feature]');
    if (huntFeatBtn) {
      e.stopPropagation();
      callbacks.onHuntFeature?.(huntFeatBtn.dataset.qaHuntFeature);
      return;
    }

    const deepenModBtn = target.closest('[data-qa-deepen-module]');
    if (deepenModBtn) {
      e.stopPropagation();
      callbacks.onDeepenModule?.({ moduleId: deepenModBtn.dataset.qaDeepenModule });
      return;
    }

    const toggleBlindSpotsBtn = target.closest('[data-qa-toggle-blind-spots]');
    if (toggleBlindSpotsBtn) {
      callbacks.onToggleBlindSpots?.();
      return;
    }

    const coverBlindSpotsBtn = target.closest('[data-qa-cover-blind-spots]');
    if (coverBlindSpotsBtn) {
      callbacks.onCoverBlindSpots?.(coverBlindSpotsBtn.dataset.qaProject || '');
      return;
    }

    const coverModBtn = target.closest('[data-qa-cover-module]');
    if (coverModBtn) {
      callbacks.onDeepenModule?.({
        moduleId: coverModBtn.dataset.qaCoverModule,
        unmappedPaths: coverModBtn.dataset.qaCoverPath ? [coverModBtn.dataset.qaCoverPath] : undefined,
        note: coverModBtn.dataset.qaCoverNote || '',
      });
      return;
    }

    const coverPathBtn = target.closest('[data-qa-cover-path]');
    if (coverPathBtn) {
      callbacks.onDeepenModule?.({
        unmappedPaths: [coverPathBtn.dataset.qaCoverPath],
        note: coverPathBtn.dataset.qaCoverNote || '',
      });
      return;
    }

    const prefillCommentBtn = target.closest('[data-qa-prefill-comment]');
    if (prefillCommentBtn) {
      callbacks.onPrefillComment?.(prefillCommentBtn.dataset.qaPrefillComment || '');
      return;
    }

    const viewModeBtn = target.closest('[data-qa-view-mode]');
    if (viewModeBtn) {
      callbacks.onViewModeChange?.(viewModeBtn.dataset.qaViewMode);
      return;
    }

    const surfaceFilterBtn = target.closest('[data-qa-surface-filter]');
    if (surfaceFilterBtn) {
      callbacks.onSurfaceFilterChange?.(surfaceFilterBtn.dataset.qaSurfaceFilter);
      return;
    }

    const expandAllBtn = target.closest('[data-qa-expand-all]');
    if (expandAllBtn) {
      callbacks.onExpandAll?.();
      return;
    }

    const collapseAllBtn = target.closest('[data-qa-collapse-all]');
    if (collapseAllBtn) {
      callbacks.onCollapseAll?.();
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
