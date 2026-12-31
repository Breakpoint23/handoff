import crypto from 'node:crypto';
import { slugify } from '../markdown.js';

/**
 * Pure QA Workbench helpers shared by DbStore, MemoryDbStore, QA telemetry producers,
 * and Docker-safe QA HTTP routes (FEAT-095).
 *
 * Invariants:
 * - Zero filesystem, child_process, or DB imports (strictly Docker-safe).
 * - Deterministic SHA-256 finding fingerprinting.
 */

export const QA_FINDING_STATUSES = Object.freeze([
  'open',
  'ticket_created',
  'intended_behavior',
  'reverify_requested',
  'dismissed',
  'resolved',
]);
export const QA_FINDING_TRIAGE_ACTIONS = Object.freeze([
  'create_ticket',
  'mark_intended_behavior',
  'reverify',
  'dismiss',
  'reopen',
]);
export const QA_TREE_APPLY_MODES = Object.freeze([
  'bootstrap',
  'upgrade_v2',
  'apply_comments',
  'refresh',
]);

const QA_SHA_ADVANCING_VERDICT_SET = new Set(['PASS', 'PASS_WITH_NOTES', 'FAIL']);

function cleanStr(val, maxLen = 0) {
  const s = typeof val === 'string' ? val.trim() : String(val ?? '').trim();
  return maxLen > 0 && s.length > maxLen ? s.slice(0, maxLen) : s;
}

function cleanUniqueStringList(list, maxItems = 64, maxLen = 160) {
  const out = [];
  const seen = new Set();
  const arr = Array.isArray(list)
    ? list
    : typeof list === 'string'
      ? list.split(',')
      : [];
  for (const raw of arr) {
    const clean = cleanStr(raw, maxLen);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Serialize a parsed finding entry from `parseQaVerdict()` into the unified
 * telemetry shape emitted by both `bug-hunt-runner.js` and `cross-harness-orchestrator.js`.
 */
export function serializeQaFindingTelemetry(entry, extra = {}) {
  const f = entry?.finding && typeof entry.finding === 'object' ? entry.finding : entry || {};
  const moduleId = cleanStr(f.moduleId ?? f.module_id ?? '', 120);
  const featureId = cleanStr(f.featureId ?? f.feature_id ?? '', 120);
  const nodeId = cleanStr(f.nodeId ?? f.node_id ?? '', 240);
  return {
    title: cleanStr(f.title || f.summary || '', 300),
    tool: cleanStr(f.tool || '', 80),
    route: cleanStr(f.route || '', 300),
    evidence: cleanStr(f.evidence || '', 2000),
    repro: cleanStr(f.repro || '', 2000),
    moduleId,
    featureId,
    nodeId,
    ...extra,
  };
}

/**
 * Compute deterministic SHA-256 fingerprint for deduplicating findings within a project.
 */
export function computeQaFindingFingerprint(projectSlug, finding = {}) {
  const slug = slugify(projectSlug || 'general');
  const tier = cleanStr(finding.tier || 'blocker', 32).toLowerCase() === 'inconvenience'
    ? 'inconvenience'
    : 'blocker';
  const moduleId = cleanStr(finding.moduleId ?? finding.module_id ?? '', 120).toLowerCase();
  const featureId = cleanStr(finding.featureId ?? finding.feature_id ?? '', 120).toLowerCase();
  const nodeId = cleanStr(finding.nodeId ?? finding.node_id ?? '', 240).toLowerCase();
  const route = cleanStr(finding.route || '', 300).toLowerCase();
  const tool = cleanStr(finding.tool || '', 80).toLowerCase();
  const title = cleanStr(finding.title || '', 300)
    .toLowerCase()
    .replace(/\s+/g, ' ');

  const material = [slug, tier, moduleId, featureId, nodeId, route, tool, title].join('\0');
  return crypto.createHash('sha256').update(material, 'utf8').digest('hex');
}

/**
 * Normalize unified QA telemetry emitted inside `orchestrationMeta` by either
 * `bug-hunt-runner.js` (`bug_hunt`) or `cross-harness-orchestrator.js` (`stage_qa`).
 * Returns `null` when no actionable QA run occurred (missing mode/verdict or `SKIPPED`).
 */
export function normalizeQaTelemetryPayload(orchestration, defaults = {}) {
  if (!orchestration || typeof orchestration !== 'object') return null;

  const rawMode = cleanStr(
    orchestration.qaMode ??
      orchestration.qa_mode ??
      (orchestration.mode === 'bug_hunt' ? 'bug_hunt' : ''),
    32
  ).toLowerCase();
  let mode = '';
  if (rawMode === 'bug_hunt' || rawMode === 'bug-hunt') {
    mode = 'bug_hunt';
  } else if (rawMode === 'stage_qa' || rawMode === 'stage-qa') {
    mode = 'stage_qa';
  } else if (orchestration.qaVerdict || orchestration.qa_verdict) {
    mode = 'stage_qa';
  }

  const verdict = cleanStr(orchestration.qaVerdict ?? orchestration.qa_verdict ?? '', 32).toUpperCase();
  if (!mode || !verdict || verdict === 'SKIPPED') {
    return null;
  }

  const scopeModuleIds = cleanUniqueStringList(
    orchestration.qaScopeModuleIds ?? orchestration.qa_scope_module_ids ?? defaults.scopeModuleIds ?? []
  );
  const lenses = cleanUniqueStringList(
    orchestration.qaLenses ?? orchestration.qa_lenses ?? defaults.lenses ?? []
  );
  const observedTools = cleanUniqueStringList(
    orchestration.qaObservedTools ?? orchestration.qa_observed_tools ?? []
  );

  const rawCounts = orchestration.qaCounts ?? orchestration.qa_counts;
  const counts =
    rawCounts && typeof rawCounts === 'object' && !Array.isArray(rawCounts)
      ? {
          total: Number(rawCounts.total || 0),
          blockers: Number(rawCounts.blockers || 0),
          inconveniences: Number(rawCounts.inconveniences || 0),
          silenced: Number(rawCounts.silenced || 0),
        }
      : { total: 0, blockers: 0, inconveniences: 0, silenced: 0 };

  const rawCoverage = orchestration.qaCoverage ?? orchestration.qa_coverage;
  const coverageSummary =
    rawCoverage?.summary && typeof rawCoverage.summary === 'object' && !Array.isArray(rawCoverage.summary)
      ? rawCoverage.summary
      : {};
  const coverageMatrix =
    rawCoverage?.matrix && typeof rawCoverage.matrix === 'object' && !Array.isArray(rawCoverage.matrix)
      ? rawCoverage.matrix
      : {};

  const headSha = cleanStr(
    orchestration.qaHeadSha ?? orchestration.qa_head_sha ?? defaults.headSha ?? '',
    80
  );
  const branch = cleanStr(
    orchestration.qaBranch ?? orchestration.qa_branch ?? defaults.branch ?? '',
    160
  );
  const summary = cleanStr(
    orchestration.qaSummary ?? orchestration.qa_summary ?? defaults.summary ?? '',
    1200
  );

  const findings = [];
  const pushFindings = (rawList, tier) => {
    if (!Array.isArray(rawList)) return;
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const base = serializeQaFindingTelemetry(item);
      if (!base.title && !base.evidence) continue;
      findings.push({
        tier,
        ...base,
      });
    }
  };
  pushFindings(orchestration.qaBlockers ?? orchestration.qa_blockers, 'blocker');
  pushFindings(orchestration.qaInconveniences ?? orchestration.qa_inconveniences, 'inconvenience');

  return {
    mode,
    verdict,
    summary,
    scopeModuleIds,
    lenses,
    headSha,
    branch,
    observedTools,
    counts,
    coverageSummary,
    coverageMatrix,
    findings,
  };
}

/**
 * Determine whether a completed QA run should advance `qa_project_state` default-branch SHAs.
 */
export function shouldAdvanceQaBaseline({
  sessionStatus = '',
  mode = '',
  verdict = '',
  branch = '',
  defaultBranch = 'main',
  headSha = '',
} = {}) {
  const cleanStatus = cleanStr(sessionStatus, 32).toLowerCase();
  const cleanMode = cleanStr(mode, 32).toLowerCase();
  const cleanVerdict = cleanStr(verdict, 32).toUpperCase();
  const cleanBranch = cleanStr(branch, 160);
  const cleanDefault = cleanStr(defaultBranch || 'main', 160) || 'main';
  const cleanSha = cleanStr(headSha, 80);

  return Boolean(
    cleanStatus === 'completed' &&
      cleanMode === 'bug_hunt' &&
      QA_SHA_ADVANCING_VERDICT_SET.has(cleanVerdict) &&
      cleanBranch &&
      cleanBranch === cleanDefault &&
      cleanSha
  );
}

/**
 * Compute project QA onboarding status from persisted `qa_project_state`.
 */
export function computeProjectQaOnboardingStatus(state) {
  if (!state || !state.manifest_present) return 'unconfigured';
  if (!state.manifest_valid) return 'invalid';
  if (Number(state.schema_version || 1) < 2) return 'v1_legacy';
  return 'ready';
}

/**
 * Build a scoped `pr_approval` ticket & orchestration prompt for `POST /api/projects/:slug/qa/tree/apply`.
 * Strictly DB-only — never touches local disk so it is 100% Docker-safe.
 */
export function buildQaTreeApplyTicket({
  project,
  state = null,
  mode = 'bootstrap',
  comments = [],
  note = '',
} = {}) {
  const slug = slugify(project?.slug || state?.project_slug || 'general');
  const projectName = cleanStr(project?.name || slug, 120);
  const cleanMode = cleanStr(mode, 32).toLowerCase();
  if (!QA_TREE_APPLY_MODES.includes(cleanMode)) {
    const err = new Error(
      `Invalid tree apply mode "${mode}". Use one of: ${QA_TREE_APPLY_MODES.join(', ')}.`
    );
    err.status = 400;
    throw err;
  }

  const detectedAdapter = cleanStr(state?.detected_adapter || '', 64);
  const manifestErrors = Array.isArray(state?.manifest_errors) ? state.manifest_errors : [];
  const danglingPaths = Array.isArray(state?.dangling_code_paths) ? state.dangling_code_paths : [];
  const extraNote = cleanStr(note, 1000);

  let title = '';
  const bodyLines = [];

  if (cleanMode === 'bootstrap') {
    title = `QA Onboarding: Bootstrap Living Functionality Tree (.handoff/qa.json v2) for ${projectName}`;
    bodyLines.push(
      `## Goal`,
      `Onboard **${projectName}** (\`${slug}\`) into Handoff QA Workbench by creating a validated \`.handoff/qa.json\` (schemaVersion \`2\`) with a Living Functionality Tree (\`tree.modules\`).`
    );
    if (detectedAdapter) {
      bodyLines.push('', `- **Detected Runtime Adapter Hint:** \`${detectedAdapter}\``);
    }
  } else if (cleanMode === 'upgrade_v2') {
    title = `QA Upgrade: Migrate .handoff/qa.json to Schema v2 Functionality Tree for ${projectName}`;
    bodyLines.push(
      `## Goal`,
      `Upgrade **${projectName}** (\`${slug}\`)'s existing \`.handoff/qa.json\` to \`schemaVersion: 2\` with a structured L1 Module -> L2 Feature -> L3 Behavior \`tree\`, preserving existing runtime/readiness config and oracle guardrails (\`intendedBehaviors\`, \`stubbedCapabilities\`, \`notTestable\`).`
    );
    if (manifestErrors.length > 0) {
      bodyLines.push('', '### Current Manifest Validation Errors to Fix');
      for (const e of manifestErrors.slice(0, 10)) {
        bodyLines.push(`- ${e}`);
      }
    }
  } else if (cleanMode === 'apply_comments') {
    title = `QA Tree Update: Apply ${comments.length} Functionality Tree Comment(s) for ${projectName}`;
    bodyLines.push(
      `## Goal`,
      `Incorporate the following operator review comments into **${projectName}** (\`${slug}\`)'s \`.handoff/qa.json\` Living Functionality Tree.`,
      '',
      '### Bundled Tree Comments'
    );
    for (let i = 0; i < comments.length; i++) {
      const c = comments[i];
      const loc = c.node_path || c.node_id || 'root';
      bodyLines.push(`${i + 1}. **\`${loc}\`** (comment \`${c.id}\`): ${c.comment}`);
    }
  } else {
    title = `QA Tree Refresh: Reconcile .handoff/qa.json Functionality Tree with Codebase for ${projectName}`;
    bodyLines.push(
      `## Goal`,
      `Refresh **${projectName}** (\`${slug}\`)'s \`.handoff/qa.json\` Living Functionality Tree so modules, \`codePaths\`, routes, features, and behavioral assertions accurately match the current codebase.`
    );
    if (danglingPaths.length > 0) {
      bodyLines.push('', '### Dangling Code Paths Detected');
      for (const d of danglingPaths.slice(0, 20)) {
        bodyLines.push(
          `- \`${d.codePath || d.code_path || ''}\` on node \`${d.nodeId || d.node_id || ''}\` (${d.reason || 'missing'})`
        );
      }
    }
  }

  if (extraNote) {
    bodyLines.push('', '### Operator Note', extraNote);
  }

  bodyLines.push(
    '',
    '### Required Host Runner Steps',
    '1. Run `handoff qa-seed --json` in the repository root to inspect stack, routes, UI views, tests, and suggested L1 modules.',
    '2. Create or update `.handoff/qa.json` (`schemaVersion: 2`) with accurate `runtime`, `readiness`, `plugins`, and `tree.modules` (L1 Modules -> L2 Features -> L3 Behaviors with valid repo-relative `codePaths`, `routes`, `lenses`, and `intended_behavior`/`stubbed`/`not_testable` guardrails where appropriate). Do NOT add any arbitrary shell hooks or forbidden keys.',
    '3. Verify the manifest and sandbox configuration by running `handoff doctor --qa` and the repository test suite (e.g., `npm test`).',
    '4. Deliver the change via a clean feature branch and pull request (`delivery_policy: pr_approval`).'
  );

  const body = bodyLines.join('\n');
  const dispatchMessage = `Execute this QA Functionality Tree update (${cleanMode}) for project "${slug}". Follow the Required Host Runner Steps in the ticket description: run \`handoff qa-seed --json\`, update \`.handoff/qa.json\` (schemaVersion 2), verify with \`handoff doctor --qa\` and the repository test suite, and submit a clean PR for review.`;

  return {
    type: 'feature',
    priority: 'medium',
    status: 'todo',
    labels: ['qa', 'functionality-tree'],
    title,
    body,
    dispatchMessage,
  };
}
