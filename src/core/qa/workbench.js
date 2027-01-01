import crypto from 'node:crypto';
import { slugify } from '../markdown.js';
import { QA_MCP_TOOL_NAMES, extractMcpToolInvocation } from '../permissions/mcp-policy.js';
import { normalizeQaBugReportFields } from './bug-report.js';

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
  'deepen_module',
]);

export const QA_SLUG_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const QA_SHA_ADVANCING_VERDICT_SET = new Set(['PASS', 'PASS_WITH_NOTES', 'FAIL']);
const VALID_QA_TOOL_SET = new Set(Object.keys(QA_MCP_TOOL_NAMES));
const EXECUTED_BEHAVIOR_STATUS_SET = new Set(['pass', 'fail', 'skipped']);
const MAX_EXECUTED_BEHAVIORS = 200;
const MAX_DEEPEN_UNMAPPED_PATHS = 40;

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

function normalizeQaToolName(rawTool) {
  const clean = cleanStr(rawTool, 120).toLowerCase();
  if (!clean) return '';
  if (VALID_QA_TOOL_SET.has(clean)) return clean;
  const mcp = extractMcpToolInvocation({ toolName: clean });
  const matched = mcp?.qaMatched?.toolName || '';
  return matched && VALID_QA_TOOL_SET.has(matched) ? matched : '';
}

/**
 * Sanitize and Proof-or-Silence-gate `executedBehaviors` entries (`[{ nodeId, status, tool }]`).
 *
 * Invariants:
 * - Returns `[]` whenever `observedTools` is empty (toolless runs cannot claim verified behaviors).
 * - Rejects entries with empty/multiline/>240-char `nodeId`, invalid `status`, or invalid/unobserved `tool`.
 * - Deduplicates by `nodeId` and bounds output to 200 entries.
 */
export function normalizeQaExecutedBehaviors(rawList, { observedTools = null } = {}) {
  const observedSet = new Set(
    [
      ...(observedTools instanceof Set
        ? observedTools
        : Array.isArray(observedTools)
          ? observedTools
          : []),
    ]
      .map((t) => normalizeQaToolName(t))
      .filter(Boolean)
  );
  if (observedSet.size === 0) return [];
  if (!Array.isArray(rawList) || rawList.length === 0) return [];

  const out = [];
  const seen = new Set();

  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawNodeId = item.nodeId ?? item.node_id;
    if (typeof rawNodeId !== 'string') continue;
    if (rawNodeId.includes('\0') || /[\r\n]/.test(rawNodeId)) continue;
    const nodeId = rawNodeId.trim();
    if (!nodeId || nodeId.length > 240 || seen.has(nodeId)) continue;

    const rawStatus = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
    if (!EXECUTED_BEHAVIOR_STATUS_SET.has(rawStatus)) continue;

    const rawToolStr = typeof item.tool === 'string' ? item.tool.trim() : '';
    let normalizedTool = '';
    if (rawToolStr) {
      normalizedTool = normalizeQaToolName(rawToolStr);
      if (!normalizedTool || !observedSet.has(normalizedTool)) continue;
    } else if (rawStatus !== 'skipped') {
      continue;
    }

    seen.add(nodeId);
    out.push({
      nodeId,
      status: rawStatus,
      tool: normalizedTool,
    });
    if (out.length >= MAX_EXECUTED_BEHAVIORS) break;
  }

  return out;
}

/**
 * Pure, Docker-safe fail-closed validator for `deepen_module` targets (`moduleId` and/or `unmappedPaths[]`).
 * Throws an Error with `.status = 400` on invalid input.
 */
export function validateDeepenModuleTarget({ moduleId = '', unmappedPaths = null } = {}) {
  let cleanModuleId = '';
  if (moduleId !== undefined && moduleId !== null && moduleId !== '') {
    if (typeof moduleId !== 'string') {
      const err = new Error('moduleId must be a valid slug string.');
      err.status = 400;
      throw err;
    }
    const trimmed = moduleId.trim();
    if (trimmed) {
      if (!QA_SLUG_ID_RE.test(trimmed) || trimmed.includes('..')) {
        const err = new Error(
          `Invalid moduleId "${trimmed}". Must match ${QA_SLUG_ID_RE.source}.`
        );
        err.status = 400;
        throw err;
      }
      cleanModuleId = trimmed;
    }
  }

  const cleanUnmappedPaths = [];
  const seenPaths = new Set();
  if (unmappedPaths !== undefined && unmappedPaths !== null) {
    if (!Array.isArray(unmappedPaths)) {
      const err = new Error('unmappedPaths must be an array of repo-relative paths.');
      err.status = 400;
      throw err;
    }
    if (unmappedPaths.length > MAX_DEEPEN_UNMAPPED_PATHS) {
      const err = new Error(
        `unmappedPaths exceeds maximum of ${MAX_DEEPEN_UNMAPPED_PATHS} paths (got ${unmappedPaths.length}).`
      );
      err.status = 400;
      throw err;
    }
    for (let i = 0; i < unmappedPaths.length; i++) {
      const rawItem = unmappedPaths[i];
      if (typeof rawItem !== 'string' || !rawItem.trim()) {
        const err = new Error(`unmappedPaths[${i}] must be a non-empty repo-relative path.`);
        err.status = 400;
        throw err;
      }
      const raw = rawItem.trim();
      if (raw.includes('\0') || /[\r\n]/.test(raw)) {
        const err = new Error(`unmappedPaths[${i}] contains invalid control characters.`);
        err.status = 400;
        throw err;
      }
      if (
        raw.startsWith('~') ||
        raw.startsWith('/') ||
        raw.startsWith('\\') ||
        /^[A-Za-z]:/.test(raw)
      ) {
        const err = new Error(`unmappedPaths[${i}] must be a repo-relative path (got "${raw}").`);
        err.status = 400;
        throw err;
      }
      const posixRaw = raw.replace(/\\/g, '/');
      const rawParts = posixRaw.split('/');
      if (rawParts.some((seg) => seg === '..')) {
        const err = new Error(
          `unmappedPaths[${i}] must not traverse outside repository root ("${raw}").`
        );
        err.status = 400;
        throw err;
      }
      const cleanedParts = rawParts.filter((seg) => seg !== '' && seg !== '.');
      if (cleanedParts.length === 0) {
        const err = new Error(
          `unmappedPaths[${i}] must reference a specific repo-relative path, not "${raw}".`
        );
        err.status = 400;
        throw err;
      }
      const normalized = cleanedParts.join('/');
      if (normalized.length > 300) {
        const err = new Error(`unmappedPaths[${i}] exceeds maximum path length of 300 characters.`);
        err.status = 400;
        throw err;
      }
      if (!seenPaths.has(normalized)) {
        seenPaths.add(normalized);
        cleanUnmappedPaths.push(normalized);
      }
    }
  }

  if (!cleanModuleId && cleanUnmappedPaths.length === 0) {
    const err = new Error(
      'deepen_module requires at least one of moduleId or a non-empty unmappedPaths array.'
    );
    err.status = 400;
    throw err;
  }

  return {
    moduleId: cleanModuleId,
    unmappedPaths: cleanUnmappedPaths,
  };
}

/**
 * Serialize a parsed finding entry from `parseQaVerdict()` into the unified
 * telemetry shape emitted by both `bug-hunt-runner.js` and `cross-harness-orchestrator.js`.
 */
export function serializeQaFindingTelemetry(entry, extra = {}) {
  const f = entry?.finding && typeof entry.finding === 'object' ? entry.finding : entry || {};
  const norm = normalizeQaBugReportFields(f);
  return {
    title: norm.title || cleanStr(norm.summary, 300),
    summary: norm.summary,
    expected: norm.expected,
    actual: norm.actual,
    impact: norm.impact,
    surface: norm.surface,
    suggestedPriority: norm.suggestedPriority,
    tool: norm.tool,
    route: norm.route,
    evidence: norm.evidence,
    repro: norm.repro,
    moduleId: norm.moduleId,
    featureId: norm.featureId,
    nodeId: norm.nodeId,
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

  const rawScopeInput =
    Array.isArray(orchestration.qaScopeNodeIds) && orchestration.qaScopeNodeIds.length > 0
      ? orchestration.qaScopeNodeIds
      : Array.isArray(orchestration.qa_scope_node_ids) && orchestration.qa_scope_node_ids.length > 0
        ? orchestration.qa_scope_node_ids
        : orchestration.qaScopeModuleIds ??
          orchestration.qa_scope_module_ids ??
          orchestration.qaScopeNodeIds ??
          orchestration.qa_scope_node_ids ??
          defaults.scopeModuleIds ??
          [];
  const scopeModuleIds = cleanUniqueStringList(rawScopeInput, 64, 240);
  const l1ScopeModuleIds = [];
  const l2ScopeFeatureIds = [];
  for (const scope of scopeModuleIds) {
    if (scope.includes('/')) l2ScopeFeatureIds.push(scope);
    else l1ScopeModuleIds.push(scope);
  }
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
      ? { ...rawCoverage.matrix }
      : {};

  const rawExecutedBehaviors =
    orchestration.qaExecutedBehaviors ??
    orchestration.qa_executed_behaviors ??
    coverageMatrix.executedBehaviors ??
    coverageMatrix.executed_behaviors ??
    [];
  const executedBehaviors = normalizeQaExecutedBehaviors(rawExecutedBehaviors, {
    observedTools,
  });
  delete coverageMatrix.executed_behaviors;
  if (executedBehaviors.length > 0) {
    coverageMatrix.executedBehaviors = executedBehaviors;
  } else {
    delete coverageMatrix.executedBehaviors;
  }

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
    l1ScopeModuleIds,
    l2ScopeFeatureIds,
    lenses,
    headSha,
    branch,
    observedTools,
    executedBehaviors,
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
  moduleId = '',
  unmappedPaths = null,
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
  const requireFullSurfaceContract =
    cleanMode === 'bootstrap' || cleanMode === 'refresh' || cleanMode === 'deepen_module';

  if (cleanMode === 'bootstrap') {
    title = `QA Onboarding: Bootstrap Living Functionality Tree (.handoff/qa.json v2) for ${projectName}`;
    bodyLines.push(
      `## Goal`,
      `Onboard **${projectName}** (\`${slug}\`) into Handoff QA Workbench by creating a validated \`.handoff/qa.json\` (schemaVersion \`2\`) with a complete, multi-surface Living Functionality Tree (\`tree.modules\`).`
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
  } else if (cleanMode === 'deepen_module') {
    const target = validateDeepenModuleTarget({ moduleId, unmappedPaths });
    if (target.moduleId && target.unmappedPaths.length > 0) {
      title = `QA Tree Deepen: Expand module "${target.moduleId}" (+${target.unmappedPaths.length} unmapped path(s)) for ${projectName}`;
    } else if (target.moduleId) {
      title = `QA Tree Deepen: Expand behavioral coverage for module "${target.moduleId}" in ${projectName}`;
    } else {
      title = `QA Tree Deepen: Map ${target.unmappedPaths.length} unmapped codebase path(s) for ${projectName}`;
    }

    bodyLines.push(
      `## Goal`,
      `Deepen **${projectName}** (\`${slug}\`)'s \`.handoff/qa.json\` Living Functionality Tree with complete, verifiable L2 Features and L3 Behaviors for the targeted module and/or unmapped codebase paths below.`
    );

    if (target.moduleId) {
      bodyLines.push('', `- **Target Module ID:** \`${target.moduleId}\``);
      const snapshotModules = Array.isArray(state?.tree_snapshot?.modules)
        ? state.tree_snapshot.modules
        : [];
      const existingMod = snapshotModules.find((m) => m && m.id === target.moduleId);
      if (existingMod) {
        const featList = Array.isArray(existingMod.features) ? existingMod.features : [];
        const behCount = featList.reduce(
          (sum, f) => sum + (Array.isArray(f?.behaviors) ? f.behaviors.length : 0),
          0
        );
        const modPaths = Array.isArray(existingMod.codePaths) ? existingMod.codePaths : [];
        const modRoutes = Array.isArray(existingMod.routes) ? existingMod.routes : [];
        bodyLines.push(
          `- **Current Snapshot:** \`${existingMod.name || target.moduleId}\` (${featList.length} feature(s), ${behCount} behavior(s))`
        );
        if (modPaths.length > 0) {
          bodyLines.push(`- **Current \`codePaths\`:** ${modPaths.map((p) => `\`${p}\``).join(', ')}`);
        }
        if (modRoutes.length > 0) {
          bodyLines.push(`- **Current \`routes\`:** ${modRoutes.map((r) => `\`${r}\``).join(', ')}`);
        }
      }
    }

    if (target.unmappedPaths.length > 0) {
      bodyLines.push('', '### Unmapped Codebase Paths to Cover');
      for (const p of target.unmappedPaths) {
        bodyLines.push(`- \`${p}\``);
      }
    }
  } else {
    title = `QA Tree Refresh: Reconcile .handoff/qa.json Functionality Tree with Codebase for ${projectName}`;
    bodyLines.push(
      `## Goal`,
      `Refresh **${projectName}** (\`${slug}\`)'s \`.handoff/qa.json\` Living Functionality Tree so modules, \`codePaths\`, routes, features, and behavioral assertions achieve full-surface accuracy with the current codebase.`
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

  if (requireFullSurfaceContract) {
    bodyLines.push(
      '',
      '### Full-Surface Behavioral Coverage Requirements',
      '- **Multi-Surface Coverage:** Declare explicit `surface` tags (`ui`, `api`, `cli`, `mcp`, `engine`, `security`) across all applicable surfaces — interactive UI workflows (views, modals, forms, navigation, theme/console/CSP checks), HTTP/API contracts (auth, boundary/error handling, SSE/streaming), CLI commands, MCP server tools, and core engine/security subsystems.',
      '- **Rich Behavioral Specs:** Provide concrete `steps[]` (Given/When/Then), `expected` outcomes, `partition` (`happy`, `boundary`, `auth`, `error`, `empty`), and repo-relative `testRefs[]` pointing to existing test files covering each feature/behavior.',
      '- **Browser Plugin Rule:** Include `"browser"` in `plugins` whenever the project exposes UI routes or frontend views.',
      '- **No Catch-All `codePaths[]` Dumping:** Do NOT dump broad catch-all `codePaths[]` (such as whole source directories or unrelated files) onto a module without corresponding L2 Features and L3 Behaviors describing their actual functionality and assertions (or explicit `intended_behavior` / `stubbed` / `not_testable` guardrails).'
    );
  }

  bodyLines.push(
    '',
    '### Required Host Runner Steps',
    '1. Run `handoff qa-seed --json` in the repository root to inspect multi-surface stack discovery (UI views/controls, HTTP routes, CLI commands, MCP servers, core subsystems, test files, and completeness audit gaps).',
    '2. Create or update `.handoff/qa.json` (`schemaVersion: 2`) with accurate `runtime`, `readiness`, `plugins` (including `"browser"` when UI routes exist), and `tree.modules` (L1 Modules -> L2 Features -> L3 Behaviors with valid repo-relative `codePaths`, `routes`, `lenses`, `surface`, `steps[]`, `expected`, `testRefs[]`, and `intended_behavior`/`stubbed`/`not_testable` guardrails where appropriate). Do NOT add any arbitrary shell hooks or forbidden keys.',
    '3. Verify the manifest, completeness report, and sandbox configuration by running `handoff doctor --qa` and the repository test suite (e.g., `npm test`).',
    '4. Deliver the change via a clean feature branch and pull request (`delivery_policy: pr_approval`).'
  );

  const body = bodyLines.join('\n');
  const dispatchMessage = `Execute this QA Functionality Tree update (${cleanMode}) for project "${slug}". Follow the Required Host Runner Steps in the ticket description: run \`handoff qa-seed --json\`, update \`.handoff/qa.json\` (schemaVersion 2) with full-surface behavioral coverage and \`testRefs[]\` (no catch-all \`codePaths[]\` dumping), verify with \`handoff doctor --qa\` and the repository test suite, and submit a clean PR for review.`;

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
