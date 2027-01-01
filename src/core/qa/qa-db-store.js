import crypto from 'node:crypto';
import { withTransaction } from '../../db/pool.js';
import {
  DEFAULT_DELIVERY_POLICY,
  getQaAgentItemId,
  slugify,
} from '../markdown.js';
import { buildQaFindingTicketSpec } from './bug-report.js';
import { computeTreeStaleness } from './functionality-tree.js';
import {
  QA_FINDING_STATUSES,
  QA_FINDING_TRIAGE_ACTIONS,
  QA_TREE_APPLY_MODES,
  computeQaFindingFingerprint,
  normalizeQaTelemetryPayload,
  shouldAdvanceQaBaseline,
  computeProjectQaOnboardingStatus,
  validateDeepenModuleTarget,
  buildQaTreeApplyTicket,
} from './workbench.js';

/**
 * PostgreSQL QA Workbench persistence helpers used by `DbStore` (FEAT-095).
 * Extracted from `src/core/db-store.js` to keep DbStore modular and cohesive.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toIso(val) {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapQaProjectStateRow(r) {
  if (!r) return null;
  return {
    project_slug: r.project_slug,
    runner_id: r.runner_id || '',
    head_sha: r.head_sha || '',
    default_branch: r.default_branch || 'main',
    manifest_present: Boolean(r.manifest_present),
    manifest_valid: Boolean(r.manifest_valid),
    schema_version: Number(r.schema_version || 0),
    detected_adapter: r.detected_adapter || '',
    manifest_errors: Array.isArray(r.manifest_errors) ? r.manifest_errors : [],
    dangling_code_paths: Array.isArray(r.dangling_code_paths) ? r.dangling_code_paths : [],
    tree_snapshot: r.tree_snapshot && typeof r.tree_snapshot === 'object' ? r.tree_snapshot : {},
    changed_paths_by_module:
      r.changed_paths_by_module && typeof r.changed_paths_by_module === 'object'
        ? r.changed_paths_by_module
        : {},
    stale_unknown_base: Boolean(r.stale_unknown_base),
    last_qa_sha: r.last_qa_sha || '',
    module_qa_shas:
      r.module_qa_shas && typeof r.module_qa_shas === 'object' ? r.module_qa_shas : {},
    last_qa_run_id: r.last_qa_run_id || null,
    updated_at: toIso(r.updated_at),
  };
}

function mapQaRunRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    project_slug: r.project_slug,
    session_id: r.session_id || null,
    item_id: r.item_id || null,
    mode: r.mode,
    scope_module_ids: Array.isArray(r.scope_module_ids) ? r.scope_module_ids : [],
    lenses: Array.isArray(r.lenses) ? r.lenses : [],
    head_sha: r.head_sha || '',
    branch: r.branch || '',
    verdict: r.verdict || '',
    summary: r.summary || '',
    observed_tools: Array.isArray(r.observed_tools) ? r.observed_tools : [],
    counts: r.counts && typeof r.counts === 'object' ? r.counts : {},
    coverage_summary:
      r.coverage_summary && typeof r.coverage_summary === 'object' ? r.coverage_summary : {},
    coverage_matrix:
      r.coverage_matrix && typeof r.coverage_matrix === 'object' ? r.coverage_matrix : {},
    created_at: toIso(r.created_at),
    completed_at: toIso(r.completed_at),
  };
}

function mapQaFindingRow(r) {
  if (!r) return null;
  const rawOcc = Number(r.occurrence_count || 1);
  return {
    id: r.id,
    run_id: r.run_id,
    project_slug: r.project_slug,
    fingerprint: r.fingerprint,
    tier: r.tier,
    status: r.status,
    module_id: r.module_id || '',
    feature_id: r.feature_id || '',
    node_id: r.node_id || '',
    title: r.title || '',
    summary: r.summary || '',
    expected: r.expected || '',
    actual: r.actual || '',
    impact: r.impact || '',
    surface: r.surface || '',
    suggested_priority: r.suggested_priority || '',
    tool: r.tool || '',
    route: r.route || '',
    evidence: r.evidence || '',
    repro: r.repro || '',
    last_seen_run_id: r.last_seen_run_id || r.run_id || null,
    occurrence_count: Number.isFinite(rawOcc) && rawOcc >= 1 ? Math.floor(rawOcc) : 1,
    linked_item_id: r.linked_item_id || null,
    triage_note: r.triage_note || '',
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function mapQaTreeCommentRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    project_slug: r.project_slug,
    node_id: r.node_id || '',
    node_path: r.node_path || '',
    comment: r.comment || '',
    status: r.status || 'open',
    apply_item_id: r.apply_item_id || null,
    apply_proposal_id: r.apply_proposal_id || null,
    applied_session_id: r.applied_session_id || null,
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function httpError(status, message, code = '') {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

export async function dbGetQaProjectBaselines(pool) {
  const res = await pool.query(
    `SELECT p.slug AS project_slug,
            p.default_branch AS project_default_branch,
            s.default_branch AS state_default_branch,
            COALESCE(s.head_sha, '') AS head_sha,
            COALESCE(s.last_qa_sha, '') AS last_qa_sha,
            COALESCE(s.module_qa_shas, '{}'::jsonb) AS module_qa_shas
     FROM projects p
     LEFT JOIN qa_project_state s ON s.project_slug = p.slug
     WHERE p.slug <> 'general'
     ORDER BY p.slug ASC`
  );
  const baselines = {};
  for (const r of res.rows) {
    baselines[r.project_slug] = {
      project_slug: r.project_slug,
      default_branch: r.project_default_branch || r.state_default_branch || 'main',
      head_sha: r.head_sha || '',
      last_qa_sha: r.last_qa_sha || '',
      module_qa_shas:
        r.module_qa_shas && typeof r.module_qa_shas === 'object' ? r.module_qa_shas : {},
    };
  }
  return baselines;
}

export async function dbUpsertQaProjectSnapshots(pool, runnerId, snapshots = []) {
  const list = Array.isArray(snapshots) ? snapshots : [];
  if (list.length === 0) return { updated: [] };
  const cleanRunnerId = String(runnerId || '').trim().slice(0, 120);

  return withTransaction(pool, async (client) => {
    const projRes = await client.query('SELECT slug, default_branch FROM projects');
    const knownProjects = new Map(projRes.rows.map((r) => [r.slug, r.default_branch || 'main']));
    const updated = [];

    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const slug = slugify(raw.projectSlug ?? raw.project_slug ?? '');
      if (!slug || slug === 'general' || !knownProjects.has(slug)) continue;

      const defaultBranch =
        String(raw.defaultBranch ?? raw.default_branch ?? knownProjects.get(slug) ?? 'main').trim() ||
        'main';
      const headSha = String(raw.headSha ?? raw.head_sha ?? '').trim().slice(0, 80);
      const manifestPresent = Boolean(raw.manifestPresent ?? raw.manifest_present);
      const manifestValid = Boolean(raw.manifestValid ?? raw.manifest_valid);
      const schemaVersion = Math.max(0, Math.floor(Number(raw.schemaVersion ?? raw.schema_version ?? 0) || 0));
      const detectedAdapter = String(raw.detectedAdapter ?? raw.detected_adapter ?? '').trim().slice(0, 64);
      const manifestErrors = Array.isArray(raw.manifestErrors ?? raw.manifest_errors)
        ? (raw.manifestErrors ?? raw.manifest_errors).slice(0, 50)
        : [];
      const danglingCodePaths = Array.isArray(raw.danglingCodePaths ?? raw.dangling_code_paths)
        ? (raw.danglingCodePaths ?? raw.dangling_code_paths).slice(0, 100)
        : [];
      const treeSnapshot =
        raw.treeSnapshot && typeof raw.treeSnapshot === 'object' && !Array.isArray(raw.treeSnapshot)
          ? raw.treeSnapshot
          : raw.tree_snapshot && typeof raw.tree_snapshot === 'object' && !Array.isArray(raw.tree_snapshot)
            ? raw.tree_snapshot
            : {};
      const changedPathsByModule =
        raw.changedPathsByModule &&
        typeof raw.changedPathsByModule === 'object' &&
        !Array.isArray(raw.changedPathsByModule)
          ? raw.changedPathsByModule
          : raw.changed_paths_by_module &&
              typeof raw.changed_paths_by_module === 'object' &&
              !Array.isArray(raw.changed_paths_by_module)
            ? raw.changed_paths_by_module
            : {};
      const staleUnknownBase = Boolean(raw.staleUnknownBase ?? raw.stale_unknown_base);

      const res = await client.query(
        `INSERT INTO qa_project_state (
          project_slug, runner_id, head_sha, default_branch,
          manifest_present, manifest_valid, schema_version, detected_adapter,
          manifest_errors, dangling_code_paths, tree_snapshot,
          changed_paths_by_module, stale_unknown_base, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11::jsonb,$12::jsonb,$13,NOW())
        ON CONFLICT (project_slug) DO UPDATE SET
          runner_id = EXCLUDED.runner_id,
          head_sha = EXCLUDED.head_sha,
          default_branch = EXCLUDED.default_branch,
          manifest_present = EXCLUDED.manifest_present,
          manifest_valid = EXCLUDED.manifest_valid,
          schema_version = EXCLUDED.schema_version,
          detected_adapter = EXCLUDED.detected_adapter,
          manifest_errors = EXCLUDED.manifest_errors,
          dangling_code_paths = EXCLUDED.dangling_code_paths,
          tree_snapshot = EXCLUDED.tree_snapshot,
          changed_paths_by_module = EXCLUDED.changed_paths_by_module,
          stale_unknown_base = EXCLUDED.stale_unknown_base,
          updated_at = NOW()
        RETURNING *`,
        [
          slug,
          cleanRunnerId,
          headSha,
          defaultBranch,
          manifestPresent,
          manifestValid,
          schemaVersion,
          detectedAdapter,
          JSON.stringify(manifestErrors),
          JSON.stringify(danglingCodePaths),
          JSON.stringify(treeSnapshot),
          JSON.stringify(changedPathsByModule),
          staleUnknownBase,
        ]
      );
      if (res.rows[0]) updated.push(mapQaProjectStateRow(res.rows[0]));
    }
    return { updated };
  });
}

export async function dbGetQaProjectState(pool, slug) {
  const clean = slugify(slug || '');
  if (!clean) return null;
  const res = await pool.query('SELECT * FROM qa_project_state WHERE project_slug = $1', [clean]);
  return mapQaProjectStateRow(res.rows[0]);
}

export async function dbListQaOverview(pool) {
  const [projRes, stateRes, latestRunsRes, findingCountsRes, commentCountsRes] = await Promise.all([
    pool.query(
      `SELECT slug, name, description, repo, default_branch, color
       FROM projects
       WHERE slug <> 'general'
       ORDER BY name ASC`
    ),
    pool.query('SELECT * FROM qa_project_state'),
    pool.query(
      `SELECT DISTINCT ON (project_slug) *
       FROM qa_runs
       ORDER BY project_slug, created_at DESC`
    ),
    pool.query(
      `SELECT project_slug,
              COUNT(*) FILTER (WHERE status IN ('open', 'reverify_requested'))::int AS open_findings,
              COUNT(*) FILTER (WHERE status IN ('open', 'reverify_requested') AND tier = 'blocker')::int AS open_blockers,
              COUNT(*) FILTER (WHERE status IN ('open', 'reverify_requested') AND tier = 'inconvenience')::int AS open_inconveniences
       FROM qa_findings
       GROUP BY project_slug`
    ),
    pool.query(
      `SELECT project_slug,
              COUNT(*) FILTER (WHERE status = 'open')::int AS open_comments,
              COUNT(*) FILTER (WHERE status = 'applying')::int AS applying_comments
       FROM qa_tree_comments
       GROUP BY project_slug`
    ),
  ]);

  const stateBySlug = new Map(stateRes.rows.map((r) => [r.project_slug, mapQaProjectStateRow(r)]));
  const runBySlug = new Map(latestRunsRes.rows.map((r) => [r.project_slug, mapQaRunRow(r)]));
  const findingsBySlug = new Map(findingCountsRes.rows.map((r) => [r.project_slug, r]));
  const commentsBySlug = new Map(commentCountsRes.rows.map((r) => [r.project_slug, r]));

  return projRes.rows.map((p) => {
    const state = stateBySlug.get(p.slug) || null;
    const latestRun = runBySlug.get(p.slug) || null;
    const fCounts = findingsBySlug.get(p.slug) || {};
    const cCounts = commentsBySlug.get(p.slug) || {};
    const staleness = state?.tree_snapshot?.modules
      ? computeTreeStaleness({
          tree: state.tree_snapshot,
          changedPathsByModule: state.changed_paths_by_module,
          staleUnknownBase: state.stale_unknown_base,
        })
      : {
          staleUnknownBase: Boolean(state?.stale_unknown_base),
          staleModuleIds: [],
          freshModuleIds: [],
          modulesById: {},
          summary: { total: 0, stale: 0, fresh: 0, staleUnknownBase: Boolean(state?.stale_unknown_base) },
        };

    return {
      project: {
        slug: p.slug,
        name: p.name,
        description: p.description || '',
        repo: p.repo || '',
        default_branch: p.default_branch || 'main',
        color: p.color || '#6366f1',
      },
      onboardingStatus: computeProjectQaOnboardingStatus(state),
      state,
      latestRun,
      counts: {
        openFindings: Number(fCounts.open_findings || 0),
        openBlockers: Number(fCounts.open_blockers || 0),
        openInconveniences: Number(fCounts.open_inconveniences || 0),
        openComments: Number(cCounts.open_comments || 0),
        applyingComments: Number(cCounts.applying_comments || 0),
      },
      staleness,
    };
  });
}

export async function dbRecordQaRunFromSession(pool, { session, item = null, orchestration = null } = {}) {
  const rawOrch = orchestration || session?.metadata?.orchestration || null;
  const telemetry = normalizeQaTelemetryPayload(rawOrch, {
    branch: item?.code_branch || '',
  });
  if (!telemetry) return null;

  const projectSlug = slugify(session?.project || item?.project || '');
  if (!projectSlug) return null;

  return withTransaction(pool, async (client) => {
    const projRes = await client.query(
      'SELECT slug, default_branch FROM projects WHERE slug = $1',
      [projectSlug]
    );
    if (!projRes.rows[0]) return null;
    const projectDefaultBranch = String(projRes.rows[0].default_branch || '').trim();

    const runId = crypto.randomUUID();
    const runRes = await client.query(
      `INSERT INTO qa_runs (
        id, project_slug, session_id, item_id, mode,
        scope_module_ids, lenses, head_sha, branch, verdict, summary,
        observed_tools, counts, coverage_summary, coverage_matrix,
        created_at, completed_at
      ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,NOW(),NOW())
      RETURNING *`,
      [
        runId,
        projectSlug,
        session?.id || null,
        session?.item_id || item?.id || null,
        telemetry.mode,
        JSON.stringify(telemetry.scopeModuleIds),
        JSON.stringify(telemetry.lenses),
        telemetry.headSha,
        telemetry.branch,
        telemetry.verdict,
        telemetry.summary,
        JSON.stringify(telemetry.observedTools),
        JSON.stringify(telemetry.counts),
        JSON.stringify(telemetry.coverageSummary),
        JSON.stringify(telemetry.coverageMatrix),
      ]
    );
    const run = mapQaRunRow(runRes.rows[0]);

    const findings = [];
    const seenFingerprints = new Set();
    for (const f of telemetry.findings) {
      const fingerprint = computeQaFindingFingerprint(projectSlug, f);
      if (seenFingerprints.has(fingerprint)) continue;
      seenFingerprints.add(fingerprint);
      const findingId = crypto.randomUUID();
      const fRes = await client.query(
        `INSERT INTO qa_findings (
          id, run_id, project_slug, fingerprint, tier, status,
          module_id, feature_id, node_id, title, tool, route, evidence, repro,
          summary, expected, actual, impact, surface, suggested_priority,
          last_seen_run_id, occurrence_count,
          created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,'open',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$2,1,NOW(),NOW())
        ON CONFLICT (project_slug, fingerprint) DO UPDATE SET
          run_id = EXCLUDED.run_id,
          last_seen_run_id = EXCLUDED.run_id,
          occurrence_count = qa_findings.occurrence_count + 1,
          tier = EXCLUDED.tier,
          module_id = CASE WHEN EXCLUDED.module_id <> '' THEN EXCLUDED.module_id ELSE qa_findings.module_id END,
          feature_id = CASE WHEN EXCLUDED.feature_id <> '' THEN EXCLUDED.feature_id ELSE qa_findings.feature_id END,
          node_id = CASE WHEN EXCLUDED.node_id <> '' THEN EXCLUDED.node_id ELSE qa_findings.node_id END,
          title = EXCLUDED.title,
          tool = EXCLUDED.tool,
          route = EXCLUDED.route,
          evidence = CASE WHEN EXCLUDED.evidence <> '' THEN EXCLUDED.evidence ELSE qa_findings.evidence END,
          repro = CASE WHEN EXCLUDED.repro <> '' THEN EXCLUDED.repro ELSE qa_findings.repro END,
          summary = CASE WHEN EXCLUDED.summary <> '' THEN EXCLUDED.summary ELSE qa_findings.summary END,
          expected = CASE WHEN EXCLUDED.expected <> '' THEN EXCLUDED.expected ELSE qa_findings.expected END,
          actual = CASE WHEN EXCLUDED.actual <> '' THEN EXCLUDED.actual ELSE qa_findings.actual END,
          impact = CASE WHEN EXCLUDED.impact <> '' THEN EXCLUDED.impact ELSE qa_findings.impact END,
          surface = CASE WHEN EXCLUDED.surface <> '' THEN EXCLUDED.surface ELSE qa_findings.surface END,
          suggested_priority = CASE WHEN EXCLUDED.suggested_priority <> '' THEN EXCLUDED.suggested_priority ELSE qa_findings.suggested_priority END,
          status = CASE
            WHEN qa_findings.status IN ('reverify_requested', 'resolved') THEN 'open'
            ELSE qa_findings.status
          END,
          updated_at = NOW()
        RETURNING *`,
        [
          findingId,
          run.id,
          projectSlug,
          fingerprint,
          f.tier,
          f.moduleId,
          f.featureId,
          f.nodeId,
          f.title,
          f.tool,
          f.route,
          f.evidence,
          f.repro,
          f.summary || '',
          f.expected || '',
          f.actual || '',
          f.impact || '',
          f.surface || '',
          f.suggestedPriority || '',
        ]
      );
      if (fRes.rows[0]) findings.push(mapQaFindingRow(fRes.rows[0]));
    }

    const existingStateRes = await client.query(
      'SELECT * FROM qa_project_state WHERE project_slug = $1 FOR UPDATE',
      [projectSlug]
    );
    const existingState = existingStateRes.rows[0] ? mapQaProjectStateRow(existingStateRes.rows[0]) : null;
    const defaultBranch =
      projectDefaultBranch || String(existingState?.default_branch || '').trim() || 'main';

    const canAdvanceBaseline = shouldAdvanceQaBaseline({
      sessionStatus: session?.status || '',
      mode: telemetry.mode,
      verdict: telemetry.verdict,
      branch: telemetry.branch,
      defaultBranch,
      headSha: telemetry.headSha,
    });

    let nextLastQaSha = existingState?.last_qa_sha || '';
    let nextModuleQaShas = { ...(existingState?.module_qa_shas || {}) };
    let nextChangedPaths = { ...(existingState?.changed_paths_by_module || {}) };
    let nextStaleUnknownBase = Boolean(existingState?.stale_unknown_base);

    if (canAdvanceBaseline) {
      const l1ScopeModuleIds = telemetry.l1ScopeModuleIds;
      const l2ScopeFeatureIds = telemetry.l2ScopeFeatureIds;
      if (l1ScopeModuleIds.length === 0 && l2ScopeFeatureIds.length === 0) {
        nextLastQaSha = telemetry.headSha;
        nextModuleQaShas = {};
        nextChangedPaths = {};
        nextStaleUnknownBase = false;
      } else if (l1ScopeModuleIds.length > 0) {
        for (const mid of l1ScopeModuleIds) {
          nextModuleQaShas[mid] = telemetry.headSha;
          nextChangedPaths[mid] = [];
        }
      }
      // Feature-only scoped sweeps (l1ScopeModuleIds.length === 0 && l2ScopeFeatureIds.length > 0)
      // NEVER advance global last_qa_sha or parent L1 module_qa_shas[parentModuleId].
    }

    const stateRes = await client.query(
      `INSERT INTO qa_project_state (
        project_slug, default_branch, last_qa_sha, module_qa_shas,
        changed_paths_by_module, stale_unknown_base, last_qa_run_id, updated_at
      ) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,NOW())
      ON CONFLICT (project_slug) DO UPDATE SET
        last_qa_sha = $3,
        module_qa_shas = $4::jsonb,
        changed_paths_by_module = $5::jsonb,
        stale_unknown_base = $6,
        last_qa_run_id = $7,
        updated_at = NOW()
      RETURNING *`,
      [
        projectSlug,
        defaultBranch,
        nextLastQaSha,
        JSON.stringify(nextModuleQaShas),
        JSON.stringify(nextChangedPaths),
        nextStaleUnknownBase,
        run.id,
      ]
    );

    return {
      run,
      findings,
      state: mapQaProjectStateRow(stateRes.rows[0]),
    };
  });
}

export async function dbListQaRuns(pool, slug, { limit = 20 } = {}) {
  const clean = slugify(slug || '');
  const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
  const res = await pool.query(
    `SELECT * FROM qa_runs
     WHERE project_slug = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [clean, safeLimit]
  );
  return res.rows.map(mapQaRunRow);
}

export async function dbListQaFindings(pool, slug, { status = '', tier = '', moduleId = '', limit = 100 } = {}) {
  const clean = slugify(slug || '');
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
  const cleanStatus = String(status || '').trim();
  const cleanTier = String(tier || '').trim();
  const cleanMod = String(moduleId || '').trim();
  const res = await pool.query(
    `SELECT * FROM qa_findings
     WHERE project_slug = $1
       AND ($2::text = '' OR status = $2)
       AND ($3::text = '' OR tier = $3)
       AND ($4::text = '' OR module_id = $4)
     ORDER BY updated_at DESC
     LIMIT $5`,
    [clean, cleanStatus, cleanTier, cleanMod, safeLimit]
  );
  return res.rows.map(mapQaFindingRow);
}

export async function dbTriageQaFinding(
  store,
  slug,
  findingId,
  {
    action,
    note = '',
    title,
    priority,
    labels,
    dispatchNow = false,
    dispatchAction = 'orchestrate',
    author = 'user',
    qaPluginsEnabled = true,
    harness = '',
    model = '',
    effort = '',
  } = {}
) {
  const cleanSlug = slugify(slug || '');
  const cleanAction = String(action || '').trim().toLowerCase();
  if (!QA_FINDING_TRIAGE_ACTIONS.includes(cleanAction)) {
    throw httpError(
      400,
      `Invalid triage action "${action}". Use one of: ${QA_FINDING_TRIAGE_ACTIONS.join(', ')}.`
    );
  }
  if (!UUID_RE.test(String(findingId || '').trim())) {
    throw httpError(404, `QA finding "${findingId}" not found.`);
  }
  if (cleanAction === 'reverify' && !qaPluginsEnabled) {
    throw httpError(403, 'QA plugins are disabled by server security profile.', 'FEATURE_DISABLED');
  }

  return withTransaction(store.pool, async (client) => {
    const fRes = await client.query(
      'SELECT * FROM qa_findings WHERE id = $1 AND project_slug = $2 FOR UPDATE',
      [String(findingId).trim(), cleanSlug]
    );
    const row = fRes.rows[0];
    if (!row) throw httpError(404, `QA finding "${findingId}" not found.`);
    const finding = mapQaFindingRow(row);
    let trimmedNote = typeof note === 'string' ? note.trim().slice(0, 1000) : String(note ?? '').trim().slice(0, 1000);

    let createdItem = null;
    let createdComment = null;
    let dispatchedSession = null;
    let dispatchedMessage = null;
    let nextStatus = finding.status;
    let nextLinkedItemId = finding.linked_item_id;

    if (cleanAction === 'dismiss') {
      nextStatus = 'dismissed';
    } else if (cleanAction === 'reopen') {
      nextStatus = 'open';
    } else if (cleanAction === 'mark_intended_behavior') {
      nextStatus = 'intended_behavior';
      const commentId = crypto.randomUUID();
      const loc = finding.node_id || finding.module_id || finding.route || 'root';
      const commentText = `Mark as intended_behavior in .handoff/qa.json: "${finding.title}"${trimmedNote ? ` — ${trimmedNote}` : ''}`;
      const cRes = await client.query(
        `INSERT INTO qa_tree_comments (
          id, project_slug, node_id, node_path, comment, status, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,'open',NOW(),NOW())
        RETURNING *`,
        [commentId, cleanSlug, finding.node_id || finding.module_id || '', loc, commentText]
      );
      createdComment = mapQaTreeCommentRow(cRes.rows[0]);
    } else if (cleanAction === 'create_ticket') {
      const spec = buildQaFindingTicketSpec(finding, {
        title,
        priority,
        labels,
        note,
        dispatchNow,
        dispatchAction,
      });
      trimmedNote = spec.note;
      if (finding.linked_item_id) {
        createdItem = await store.getItem(finding.linked_item_id, client);
      }
      if (!createdItem) {
        createdItem = await store.createItem(
          {
            project: cleanSlug,
            type: spec.type,
            title: spec.title,
            priority: spec.priority,
            status: spec.status,
            labels: spec.labels,
            body: spec.body,
            author: String(author || 'user'),
          },
          client
        );
        if (spec.dispatchNow) {
          const dispatched = await store._enqueueSessionWithClient(client, {
            itemId: createdItem.id,
            action: spec.dispatchAction,
            message: spec.dispatchMessage,
            deliveryPolicy: DEFAULT_DELIVERY_POLICY,
            harness: String(harness || '').trim(),
            model: String(model || '').trim(),
            reasoningEffort: String(effort || '').trim(),
            author: String(author || 'user'),
            metadata: {
              qa_finding_id: finding.id,
            },
          });
          createdItem = dispatched?.item || createdItem;
          dispatchedSession = dispatched?.session || null;
          dispatchedMessage = dispatched?.message || null;
        }
      }
      nextStatus = 'ticket_created';
      nextLinkedItemId = createdItem.id;
    } else if (cleanAction === 'reverify') {
      nextStatus = 'reverify_requested';
      const qaAgent =
        typeof store.ensureProjectQaAgent === 'function'
          ? await store.ensureProjectQaAgent(cleanSlug, client)
          : null;
      const qaItemId = qaAgent?.id || getQaAgentItemId(cleanSlug);
      const reverifyMsg = [
        `Re-verify QA finding "${finding.title}" (${finding.tier}) against the live ephemeral sandbox.`,
        finding.route ? `Route: ${finding.route}` : '',
        finding.tool ? `Tool: ${finding.tool}` : '',
        finding.repro ? `Repro: ${finding.repro}` : '',
        trimmedNote ? `Operator note: ${trimmedNote}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const dispatched = await store._enqueueSessionWithClient(client, {
        itemId: qaItemId,
        action: 'message',
        sandbox: true,
        message: reverifyMsg,
        harness: String(harness || '').trim(),
        model: String(model || '').trim(),
        reasoningEffort: String(effort || '').trim(),
        author: String(author || 'user'),
        metadata: {
          qa_mode: 'bug-hunt',
          qa_modules: finding.module_id ? [finding.module_id] : [],
          reverify_finding_id: finding.id,
        },
      });
      dispatchedSession = dispatched.session;
      dispatchedMessage = dispatched.message;
    }

    if (!QA_FINDING_STATUSES.includes(nextStatus)) {
      throw httpError(400, `Invalid next finding status "${nextStatus}".`);
    }

    const upd = await client.query(
      `UPDATE qa_findings
       SET status = $2,
           linked_item_id = $3,
           triage_note = $4,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [finding.id, nextStatus, nextLinkedItemId, trimmedNote || finding.triage_note]
    );

    return {
      finding: mapQaFindingRow(upd.rows[0]),
      item: createdItem,
      comment: createdComment,
      session: dispatchedSession,
      message: dispatchedMessage,
    };
  });
}

export async function dbListQaTreeComments(pool, slug, { status = '' } = {}) {
  const clean = slugify(slug || '');
  const cleanStatus = String(status || '').trim();
  const res = await pool.query(
    `SELECT * FROM qa_tree_comments
     WHERE project_slug = $1
       AND ($2::text = '' OR status = $2)
     ORDER BY created_at ASC`,
    [clean, cleanStatus]
  );
  return res.rows.map(mapQaTreeCommentRow);
}

export async function dbCreateQaTreeComment(pool, slug, { nodeId = '', nodePath = '', comment = '' } = {}) {
  const clean = slugify(slug || '');
  const trimmed = String(comment || '').trim();
  if (!trimmed) throw httpError(400, 'Comment text is required.');
  if (trimmed.length > 2000) throw httpError(400, 'Comment exceeds 2000 character limit.');

  const projRes = await pool.query('SELECT slug FROM projects WHERE slug = $1', [clean]);
  if (!projRes.rows[0]) throw httpError(404, `Project "${clean}" not found.`);

  const id = crypto.randomUUID();
  const res = await pool.query(
    `INSERT INTO qa_tree_comments (
      id, project_slug, node_id, node_path, comment, status, created_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5,'open',NOW(),NOW())
    RETURNING *`,
    [
      id,
      clean,
      String(nodeId || '').trim().slice(0, 240),
      String(nodePath || nodeId || '').trim().slice(0, 300),
      trimmed,
    ]
  );
  return mapQaTreeCommentRow(res.rows[0]);
}

export async function dbDeleteQaTreeComment(pool, slug, commentId) {
  const clean = slugify(slug || '');
  if (!UUID_RE.test(String(commentId || '').trim())) {
    throw httpError(404, `Tree comment "${commentId}" not found.`);
  }
  return withTransaction(pool, async (client) => {
    const res = await client.query(
      'SELECT * FROM qa_tree_comments WHERE id = $1 AND project_slug = $2 FOR UPDATE',
      [String(commentId).trim(), clean]
    );
    const row = res.rows[0];
    if (!row) throw httpError(404, `Tree comment "${commentId}" not found.`);
    if (row.status === 'applying') {
      throw httpError(
        409,
        'Cannot delete a tree comment while it is bound to an active apply ticket/proposal.',
        'COMMENT_APPLYING'
      );
    }
    await client.query('DELETE FROM qa_tree_comments WHERE id = $1', [row.id]);
    return { deleted: row.id };
  });
}

export async function dbApplyQaTreeChange(
  store,
  slug,
  {
    mode = 'bootstrap',
    commentIds = null,
    moduleId = '',
    unmappedPaths = null,
    createProposalOnly = false,
    dispatchNow = true,
    note = '',
    author = 'user',
    harness = '',
    model = '',
    effort = '',
  } = {}
) {
  const cleanSlug = slugify(slug || '');
  const cleanMode = String(mode || '').trim().toLowerCase();
  if (!QA_TREE_APPLY_MODES.includes(cleanMode)) {
    throw httpError(
      400,
      `Invalid tree apply mode "${mode}". Use one of: ${QA_TREE_APPLY_MODES.join(', ')}.`
    );
  }

  let deepenTarget = null;
  if (cleanMode === 'deepen_module') {
    deepenTarget = validateDeepenModuleTarget({ moduleId, unmappedPaths });
  }

  let explicitCommentIds = null;
  if (cleanMode === 'apply_comments' && commentIds !== null && commentIds !== undefined) {
    if (!Array.isArray(commentIds)) {
      throw httpError(400, 'commentIds must be an array of UUID strings.');
    }
    explicitCommentIds = [...new Set(commentIds.map((c) => String(c || '').trim()).filter(Boolean))];
    if (explicitCommentIds.length === 0) {
      throw httpError(400, 'commentIds must contain at least one comment ID.');
    }
    if (explicitCommentIds.some((id) => !UUID_RE.test(id))) {
      throw httpError(400, 'commentIds must contain valid UUIDs.');
    }
  }

  return withTransaction(store.pool, async (client) => {
    const projRes = await client.query('SELECT * FROM projects WHERE slug = $1', [cleanSlug]);
    if (!projRes.rows[0]) throw httpError(404, `Project "${cleanSlug}" not found.`);
    const project = projRes.rows[0];

    const stateRes = await client.query(
      'SELECT * FROM qa_project_state WHERE project_slug = $1',
      [cleanSlug]
    );
    const state = stateRes.rows[0] ? mapQaProjectStateRow(stateRes.rows[0]) : null;

    let lockedComments = [];
    if (cleanMode === 'apply_comments') {
      const cRes = explicitCommentIds
        ? await client.query(
            `SELECT * FROM qa_tree_comments
             WHERE project_slug = $1 AND status = 'open' AND id = ANY($2::uuid[])
             ORDER BY created_at ASC
             FOR UPDATE`,
            [cleanSlug, explicitCommentIds]
          )
        : await client.query(
            `SELECT * FROM qa_tree_comments
             WHERE project_slug = $1 AND status = 'open'
             ORDER BY created_at ASC
             FOR UPDATE`,
            [cleanSlug]
          );
      lockedComments = cRes.rows.map(mapQaTreeCommentRow);
      if (explicitCommentIds && lockedComments.length !== explicitCommentIds.length) {
        throw httpError(
          409,
          'One or more requested tree comments are no longer open (already applying, applied, or missing).',
          'COMMENTS_NOT_OPEN'
        );
      }
      if (lockedComments.length === 0) {
        throw httpError(400, 'No open tree comments available to apply.');
      }
    }

    const spec = buildQaTreeApplyTicket({
      project,
      state,
      mode: cleanMode,
      comments: lockedComments,
      note,
      moduleId: deepenTarget?.moduleId || '',
      unmappedPaths: deepenTarget?.unmappedPaths || null,
    });

    const lockedIds = lockedComments.map((c) => c.id);

    if (createProposalOnly) {
      const propRes = await store.createProposal(
        {
          mode: 'create',
          itemId: null,
          title: spec.title,
          summary: spec.title,
          author: String(author || 'user'),
          payload: {
            project: cleanSlug,
            type: spec.type,
            title: spec.title,
            priority: spec.priority,
            status: spec.status,
            labels: spec.labels,
            body: spec.body,
          },
          postChatMessage: false,
        },
        client
      );

      let updatedComments = [];
      if (lockedIds.length > 0) {
        const uRes = await client.query(
          `UPDATE qa_tree_comments
           SET status = 'applying',
               apply_proposal_id = $2,
               apply_item_id = NULL,
               updated_at = NOW()
           WHERE project_slug = $1 AND status = 'open' AND id = ANY($3::uuid[])
           RETURNING *`,
          [cleanSlug, propRes.proposal.id, lockedIds]
        );
        updatedComments = uRes.rows.map(mapQaTreeCommentRow);
      }

      return {
        mode: 'proposal',
        applyMode: cleanMode,
        proposal: propRes.proposal,
        item: null,
        session: null,
        message: propRes.message || null,
        comments: updatedComments,
      };
    }

    const createdItem = await store.createItem(
      {
        project: cleanSlug,
        type: spec.type,
        title: spec.title,
        priority: spec.priority,
        status: spec.status,
        labels: spec.labels,
        body: spec.body,
        author: String(author || 'user'),
      },
      client
    );

    let dispatched = null;
    if (dispatchNow !== false) {
      dispatched = await store._enqueueSessionWithClient(client, {
        itemId: createdItem.id,
        action: 'orchestrate',
        message: spec.dispatchMessage,
        deliveryPolicy: DEFAULT_DELIVERY_POLICY,
        harness: String(harness || '').trim(),
        model: String(model || '').trim(),
        reasoningEffort: String(effort || '').trim(),
        author: String(author || 'user'),
        metadata: {
          qa_tree_apply_mode: cleanMode,
          ...(lockedIds.length > 0 ? { qa_tree_comment_ids: lockedIds } : {}),
          ...(deepenTarget?.moduleId ? { qa_tree_module_id: deepenTarget.moduleId } : {}),
          ...(deepenTarget?.unmappedPaths?.length > 0
            ? { qa_tree_unmapped_paths: deepenTarget.unmappedPaths }
            : {}),
        },
      });
    }

    let updatedComments = [];
    if (lockedIds.length > 0) {
      const uRes = await client.query(
        `UPDATE qa_tree_comments
         SET status = 'applying',
             apply_item_id = $2,
             apply_proposal_id = NULL,
             updated_at = NOW()
         WHERE project_slug = $1 AND status = 'open' AND id = ANY($3::uuid[])
         RETURNING *`,
        [cleanSlug, createdItem.id, lockedIds]
      );
      updatedComments = uRes.rows.map(mapQaTreeCommentRow);
    }

    return {
      mode: 'item',
      applyMode: cleanMode,
      proposal: null,
      item: dispatched?.item || createdItem,
      session: dispatched?.session || null,
      message: dispatched?.message || null,
      comments: updatedComments,
    };
  });
}

// ---- Lifecycle transition helpers (called in-transaction from DbStore) ----

export async function dbPromoteCommentsOnProposalApproved(client, proposalId, itemId) {
  if (!proposalId || !itemId) return 0;
  const res = await client.query(
    `UPDATE qa_tree_comments
     SET apply_item_id = $2, updated_at = NOW()
     WHERE status = 'applying' AND apply_proposal_id = $1`,
    [proposalId, itemId]
  );
  return res.rowCount || 0;
}

export async function dbRevertCommentsOnProposalRejected(client, proposalId) {
  if (!proposalId) return 0;
  const res = await client.query(
    `UPDATE qa_tree_comments
     SET status = 'open', apply_proposal_id = NULL, apply_item_id = NULL, updated_at = NOW()
     WHERE status = 'applying' AND apply_proposal_id = $1`,
    [proposalId]
  );
  return res.rowCount || 0;
}

export async function dbTransitionCommentsOnItemStatus(client, itemId, status, appliedSessionId = null) {
  if (!itemId) return 0;
  if (status === 'done') {
    const res = await client.query(
      `UPDATE qa_tree_comments
       SET status = 'applied',
           applied_session_id = COALESCE($2::uuid, applied_session_id),
           updated_at = NOW()
       WHERE status = 'applying' AND apply_item_id = $1`,
      [itemId, appliedSessionId || null]
    );
    return res.rowCount || 0;
  }
  if (status === 'wont_fix') {
    const res = await client.query(
      `UPDATE qa_tree_comments
       SET status = 'open', apply_item_id = NULL, apply_proposal_id = NULL, updated_at = NOW()
       WHERE status = 'applying' AND apply_item_id = $1`,
      [itemId]
    );
    return res.rowCount || 0;
  }
  return 0;
}

export async function dbRevertCommentsBeforeItemDelete(client, itemId) {
  if (!itemId) return 0;
  const res = await client.query(
    `UPDATE qa_tree_comments
     SET status = 'open', apply_item_id = NULL, apply_proposal_id = NULL, updated_at = NOW()
     WHERE status = 'applying' AND apply_item_id = $1`,
    [itemId]
  );
  return res.rowCount || 0;
}
