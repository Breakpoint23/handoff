import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { TOOL_ROOT } from '../config.js';
import { normalizeHarnessId } from '../harnesses/base.js';
import { QA_VERDICTS, QA_FINDING_TIERS, evaluateQaFindingsVerdict } from './coverage.js';
import {
  matchDiffPathsToTreeModules,
  projectTreeToLegacySurfaces,
  filterTreeByScopes,
} from './functionality-tree.js';
import { QA_MCP_TOOL_NAMES, extractMcpToolInvocation } from '../permissions/mcp-policy.js';
import { normalizeQaBugReportFields } from './bug-report.js';
import { normalizeQaExecutedBehaviors } from './workbench.js';

export const QA_LENSES = Object.freeze([
  Object.freeze({
    id: 'ui-theme-console-csp',
    name: 'UI / Theme / Console / CSP Critic',
    tools: ['qa_browser_navigate', 'qa_browser_snapshot', 'qa_browser_action', 'qa_browser_screenshot'],
    focus:
      'Inspect rendered UI routes, light/dark theme contrast, broken assets, console/page errors, CSP violations, layout overflow, and interactive controls.',
  }),
  Object.freeze({
    id: 'api-auth-sse-fuzzer',
    name: 'API / Auth / SSE Boundary Fuzzer',
    tools: ['qa_http_probe', 'qa_http_fuzz', 'qa_sse_probe', 'qa_mcp_probe', 'qa_sandbox_logs'],
    focus:
      'Probe HTTP endpoints, boundary/malformed inputs, auth & status-code invariants, SSE stream stability/disconnects, MCP stdio contracts, and server error logs.',
  }),
  Object.freeze({
    id: 'fresh-first-run-explorer',
    name: 'Fresh First-Run Explorer',
    tools: ['qa_http_probe', 'qa_browser_navigate', 'qa_browser_snapshot', 'qa_sandbox_logs'],
    focus:
      'Verify clean-state bootstrap, empty-state flows, declared critical journeys and assertions, and absence of uncaught server or client errors.',
  }),
]);

const VALID_QA_TOOL_SET = new Set(Object.keys(QA_MCP_TOOL_NAMES));
const QA_TOOL_MENTION_RE = /\b(qa_[a-z0-9_]+)\b/gi;

const UI_PATH_RE =
  /(?:^|\/)(?:public|ui|web|frontend|client|static|views|components|pages|styles|assets)\/|\.(?:css|scss|less|html|htm|jsx|tsx|vue|svelte|svg)$/i;
const API_PATH_RE =
  /(?:^|\/)(?:routes|api|server|controllers|handlers|middleware|auth|db|store|schema|openapi|swagger)\b|openapi\.(?:json|ya?ml)$/i;
const SSE_PATH_RE = /(?:^|\/)(?:sse|stream|events?|ws|socket|hub)/i;
const MCP_PATH_RE = /(?:^|\/)(?:mcp|handoff-mcp|handoff-qa-mcp)/i;
const QA_PATH_RE = /(?:^|\/)\.handoff\/qa\.json$|(?:^|\/)qa\//i;
const TEST_OR_DOC_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|docs?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.md$/i;

function normalizeRelPath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/**
 * Inspect streamed ACP events and record every verified `handoff-qa` MCP tool call
 * (`handoff-qa__*`, `handoff-qa/*`, or lazy `call_mcp_tool`) into `targetSet`.
 */
export function recordObservedQaTools(events, targetSet = null) {
  const list = Array.isArray(events) ? events : events ? [events] : [];
  const recorded = [];

  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const isToolCallEvent =
      ev.kind === 'tool_call' ||
      (ev.type === 'message' && ev.kind === 'tool_call');
    if (!isToolCallEvent) continue;

    const toolName = String(ev.metadata?.tool || ev.senderName || '').trim();
    const title = String(ev.senderName || '').trim();
    const rawInput =
      ev.metadata?.input && typeof ev.metadata.input === 'object' && !Array.isArray(ev.metadata.input)
        ? ev.metadata.input
        : {};

    const mcp = extractMcpToolInvocation({ toolName, title, rawInput });
    const matchedName = mcp?.qaMatched?.toolName || '';
    if (matchedName && VALID_QA_TOOL_SET.has(matchedName)) {
      if (targetSet instanceof Set) {
        targetSet.add(matchedName);
      }
      recorded.push(matchedName);
    }
  }

  return recorded;
}

/**
 * Collect repo-relative changed file paths against `targetBranch...HEAD` (never throws).
 */
export function collectGitDiffPaths({ cwd = '', targetBranch = 'main', execFn = null } = {}) {
  const repoDir = String(cwd || '').trim();
  if (!repoDir) return { ok: false, paths: [] };

  const runGit = (args) => {
    if (typeof execFn === 'function') {
      return execFn('git', args, { cwd: repoDir });
    }
    return execFileSync('git', args, {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  };

  const base = String(targetBranch || 'main').trim() || 'main';
  const candidates = [
    ['diff', '--name-only', `${base}...HEAD`],
    ['diff', '--name-only', 'HEAD~1..HEAD'],
  ];

  for (const args of candidates) {
    try {
      const stdout = String(runGit(args) || '');
      const paths = [];
      const seen = new Set();
      for (const line of stdout.split(/\r?\n/)) {
        const clean = normalizeRelPath(line);
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        paths.push(clean);
      }
      return { ok: true, paths };
    } catch {
      // Try next fallback ref
    }
  }

  return { ok: false, paths: [] };
}

/**
 * Map `git diff` paths to relevant `.handoff/qa.json` surfaces, plugins, lenses,
 * and unchanged areas (`diffScopedOut`) for diff-scoped `stage-qa`.
 */
export function scopeQaDiffToSurfaces({ diffPaths = [], manifest = null } = {}) {
  const cleanPaths = (Array.isArray(diffPaths) ? diffPaths : [])
    .map(normalizeRelPath)
    .filter(Boolean);

  const manifestPlugins = Array.isArray(manifest?.plugins) ? [...manifest.plugins] : [];
  const allUiRoutes = Array.isArray(manifest?.surfaces?.uiRoutes)
    ? [...manifest.surfaces.uiRoutes]
    : [];
  const allApiSpecPath = String(manifest?.surfaces?.apiSpecPath || '').trim();
  const allMcpServers = Array.isArray(manifest?.mcpServers) ? [...manifest.mcpServers] : [];
  const allJourneys = Array.isArray(manifest?.surfaces?.criticalJourneys)
    ? [...manifest.surfaces.criticalJourneys]
    : [];
  const adapter = String(manifest?.runtime?.adapter || '').trim().toLowerCase();

  const mcpEntryPaths = new Set(
    allMcpServers
      .map((s) => normalizeRelPath(s?.entry || ''))
      .filter(Boolean)
  );
  const isMcpOnlyProject = adapter === 'mcp-stdio';

  // Prefer deterministic v2 Functionality Tree module codePaths when declared
  const treeModules = Array.isArray(manifest?.tree?.modules) ? manifest.tree.modules : [];
  if (treeModules.length > 0) {
    const { changedPathsByModule, matchedModuleIds, unmatchedPaths } =
      matchDiffPathsToTreeModules(manifest.tree, cleanPaths);
    const qaConfigChanged = cleanPaths.some((p) => /(?:^|\/)\.handoff\/qa\.json$/i.test(p));
    const allDocsOrTests =
      cleanPaths.length > 0 && cleanPaths.every((p) => TEST_OR_DOC_PATH_RE.test(p));
    const unmatchedNonDoc = unmatchedPaths.filter((p) => !TEST_OR_DOC_PATH_RE.test(p));

    const broadScope =
      cleanPaths.length === 0 ||
      qaConfigChanged ||
      allDocsOrTests ||
      unmatchedNonDoc.length > 0 ||
      matchedModuleIds.length === 0;

    const matchedSet = new Set(matchedModuleIds);
    const scopedModules = broadScope
      ? treeModules
      : treeModules.filter((m) => matchedSet.has(m.id));
    const untouchedModules = broadScope
      ? []
      : treeModules.filter((m) => !matchedSet.has(m.id));

    const scopedProjected = broadScope
      ? null
      : projectTreeToLegacySurfaces({ modules: scopedModules }, null);

    const declaredLensIds = new Set();
    for (const mod of scopedModules) {
      for (const lid of Array.isArray(mod.lenses) ? mod.lenses : []) declaredLensIds.add(lid);
      for (const feat of Array.isArray(mod.features) ? mod.features : []) {
        for (const beh of Array.isArray(feat.behaviors) ? feat.behaviors : []) {
          for (const lid of Array.isArray(beh.lenses) ? beh.lenses : []) declaredLensIds.add(lid);
        }
      }
    }

    const lenses =
      declaredLensIds.size > 0
        ? QA_LENSES.filter((l) => declaredLensIds.has(l.id))
        : isMcpOnlyProject
          ? [QA_LENSES[1], QA_LENSES[2]]
          : [...QA_LENSES];

    const lensIdSet = new Set(lenses.map((l) => l.id));
    const scopedUiRoutes = isMcpOnlyProject
      ? []
      : broadScope
        ? allUiRoutes
        : scopedProjected.uiRoutes;
    const includeUi = !isMcpOnlyProject && (broadScope || lensIdSet.has('ui-theme-console-csp'));
    const includeApi = !isMcpOnlyProject && (broadScope || lensIdSet.has('api-auth-sse-fuzzer'));
    const includeSse = includeApi;
    const includeMcp =
      isMcpOnlyProject ||
      broadScope ||
      scopedModules.some(
        (m) =>
          /mcp/i.test(m.id) ||
          (Array.isArray(m.codePaths) &&
            m.codePaths.some((cp) => MCP_PATH_RE.test(cp) || mcpEntryPaths.has(cp)))
      );

    const activePlugins = manifestPlugins.filter((plugin) => {
      const p = String(plugin || '').trim().toLowerCase();
      if (!p) return false;
      if (broadScope) return true;
      if (p.includes('browser') || p.includes('ui')) return includeUi;
      if (p.includes('sse')) return includeSse;
      if (p.includes('mcp')) return includeMcp;
      if (p.includes('http') || p.includes('api') || p.includes('fuzz')) return includeApi;
      return true;
    });

    const diffScopedOut = untouchedModules.map((m) => ({
      id: `diff-scope-module-${m.id}`,
      area: `Unchanged module: ${m.name} (${m.id})`,
      reason: 'Diff touched no codePaths declared for this module; scoped out of diff-scoped stage-qa.',
    }));

    return {
      diffPaths: cleanPaths,
      broadScope,
      scopeSource: 'tree',
      moduleIds: scopedModules.map((m) => m.id),
      scopedModules,
      changedPathsByModule,
      touchedCategories: broadScope ? ['tree_broad'] : scopedModules.map((m) => `module:${m.id}`),
      lenses,
      activePlugins: activePlugins.length > 0 ? activePlugins : manifestPlugins,
      uiRoutes: scopedUiRoutes,
      apiSpecPath: includeApi ? allApiSpecPath : '',
      mcpServers: includeMcp ? allMcpServers : [],
      criticalJourneys: broadScope ? allJourneys : scopedProjected.criticalJourneys,
      diffScopedOut,
    };
  }

  const touched = new Set();
  for (const filePath of cleanPaths) {
    if (TEST_OR_DOC_PATH_RE.test(filePath)) {
      touched.add('docs_or_tests');
      continue;
    }
    let matchedSpecific = false;
    if (QA_PATH_RE.test(filePath)) {
      touched.add('qa');
      matchedSpecific = true;
    }
    if (UI_PATH_RE.test(filePath)) {
      touched.add('ui');
      matchedSpecific = true;
    }
    if (SSE_PATH_RE.test(filePath)) {
      touched.add('sse');
      touched.add('api');
      matchedSpecific = true;
    }
    if (MCP_PATH_RE.test(filePath) || mcpEntryPaths.has(filePath)) {
      touched.add('mcp');
      matchedSpecific = true;
    }
    if (API_PATH_RE.test(filePath)) {
      touched.add('api');
      matchedSpecific = true;
    }
    if (!matchedSpecific) {
      touched.add('core');
    }
  }

  const broadScope =
    cleanPaths.length === 0 ||
    touched.has('core') ||
    touched.has('qa') ||
    (touched.size === 1 && touched.has('docs_or_tests'));

  const includeUi = !isMcpOnlyProject && (broadScope || touched.has('ui'));
  const includeApi = !isMcpOnlyProject && (broadScope || touched.has('api') || touched.has('sse'));
  const includeSse = !isMcpOnlyProject && (broadScope || touched.has('sse') || touched.has('api'));
  const includeMcp = isMcpOnlyProject || broadScope || touched.has('mcp');

  const lenses = [];
  if (includeUi) lenses.push(QA_LENSES[0]);
  if (includeApi || includeSse || includeMcp) lenses.push(QA_LENSES[1]);
  lenses.push(QA_LENSES[2]);

  const activePlugins = manifestPlugins.filter((plugin) => {
    const p = String(plugin || '').trim().toLowerCase();
    if (!p) return false;
    if (broadScope) return true;
    if (p.includes('browser') || p.includes('ui')) return includeUi;
    if (p.includes('sse')) return includeSse;
    if (p.includes('mcp')) return includeMcp;
    if (p.includes('http') || p.includes('api') || p.includes('fuzz')) return includeApi;
    return true;
  });

  const diffScopedOut = [];
  if (!broadScope) {
    if (!includeUi && allUiRoutes.length > 0) {
      diffScopedOut.push({
        area: `Unchanged UI routes (${allUiRoutes.join(', ')})`,
        reason: 'Diff touched no UI/frontend files; scoped out of diff-scoped stage-qa.',
      });
    }
    if (!includeApi && allApiSpecPath) {
      diffScopedOut.push({
        area: `Unchanged API surface (${allApiSpecPath})`,
        reason: 'Diff touched no API/server/route files; scoped out of diff-scoped stage-qa.',
      });
    }
    if (!includeMcp && allMcpServers.length > 0) {
      const names = allMcpServers.map((s) => s?.name).filter(Boolean);
      diffScopedOut.push({
        area: `Unchanged MCP servers (${names.join(', ') || 'mcp'})`,
        reason: 'Diff touched no MCP server files; scoped out of diff-scoped stage-qa.',
      });
    }
  }

  return {
    diffPaths: cleanPaths,
    broadScope,
    scopeSource: 'heuristics',
    moduleIds: [],
    scopedModules: [],
    touchedCategories: [...touched],
    lenses,
    activePlugins: activePlugins.length > 0 ? activePlugins : manifestPlugins,
    uiRoutes: includeUi ? allUiRoutes : [],
    apiSpecPath: includeApi ? allApiSpecPath : '',
    mcpServers: includeMcp ? allMcpServers : [],
    criticalJourneys: allJourneys,
    diffScopedOut,
  };
}

const MAX_PROMPT_TREE_BEHAVIORS = 60;

function formatTreeBehaviorsSection(modules) {
  if (!Array.isArray(modules) || modules.length === 0) return [];
  const behaviorLines = [];
  let renderedCount = 0;
  let overflowCount = 0;

  for (const mod of modules) {
    if (!mod || typeof mod !== 'object') continue;
    const modSurface = typeof mod.surface === 'string' ? mod.surface.trim() : '';
    const features = Array.isArray(mod.features) ? mod.features : [];
    for (const feat of features) {
      if (!feat || typeof feat !== 'object') continue;
      const featSurface = (typeof feat.surface === 'string' ? feat.surface.trim() : '') || modSurface;
      const featRoute =
        (typeof feat.route === 'string' ? feat.route.trim() : '') ||
        (Array.isArray(feat.routes) && typeof feat.routes[0] === 'string' ? feat.routes[0].trim() : '');
      const featSteps = Array.isArray(feat.steps) ? feat.steps.filter((s) => typeof s === 'string' && s.trim()) : [];
      const featExpected = typeof feat.expected === 'string' ? feat.expected.trim() : '';
      const behaviors = Array.isArray(feat.behaviors) ? feat.behaviors : [];

      const assertionBehaviors = behaviors.filter(
        (b) => b && typeof b === 'object' && (!b.kind || b.kind === 'assertion')
      );
      if (assertionBehaviors.length === 0 && featSteps.length === 0 && !featExpected) continue;

      const featMetaParts = [];
      if (featSurface) featMetaParts.push(`surface: \`${featSurface}\``);
      if (featRoute) featMetaParts.push(`route: \`${featRoute}\``);
      const featMeta = featMetaParts.length > 0 ? ` [${featMetaParts.join(', ')}]` : '';
      behaviorLines.push(`- **${mod.name || mod.id} / ${feat.name || feat.id}** (\`${mod.id}/${feat.id}\`)${featMeta}`);
      if (featSteps.length > 0) {
        behaviorLines.push(`  - Feature steps: ${featSteps.map((s, idx) => `${idx + 1}) ${s}`).join(' -> ')}`);
      }
      if (featExpected) {
        behaviorLines.push(`  - Feature expected: ${featExpected}`);
      }

      for (const beh of assertionBehaviors) {
        if (renderedCount >= MAX_PROMPT_TREE_BEHAVIORS) {
          overflowCount += 1;
          continue;
        }
        renderedCount += 1;
        const nodeId =
          (typeof beh.nodeId === 'string' && beh.nodeId.trim()) ||
          `${mod.id}/${feat.id}/${beh.id}`;
        const behSurface = (typeof beh.surface === 'string' ? beh.surface.trim() : '') || featSurface;
        const behRoute = (typeof beh.route === 'string' ? beh.route.trim() : '') || featRoute;
        const metaParts = [];
        if (behSurface) metaParts.push(`surface: \`${behSurface}\``);
        if (beh.partition) metaParts.push(`partition: \`${beh.partition}\``);
        if (beh.severity) metaParts.push(`severity: \`${beh.severity}\``);
        if (behRoute) metaParts.push(`route: \`${behRoute}\``);
        const metaStr = metaParts.length > 0 ? ` [${metaParts.join(', ')}]` : '';
        behaviorLines.push(`  - \`${nodeId}\`${metaStr}: ${beh.title || beh.id}`);
        const steps = Array.isArray(beh.steps)
          ? beh.steps.filter((s) => typeof s === 'string' && s.trim())
          : [];
        if (steps.length > 0) {
          behaviorLines.push(`    - Steps: ${steps.map((s, idx) => `${idx + 1}) ${s}`).join(' -> ')}`);
        }
        if (typeof beh.expected === 'string' && beh.expected.trim()) {
          behaviorLines.push(`    - Expected: ${beh.expected.trim()}`);
        }
      }
    }
  }

  if (behaviorLines.length === 0) return [];
  if (overflowCount > 0) {
    behaviorLines.push(`- _(... +${overflowCount} additional behavior(s) omitted for brevity)_`);
  }
  return [
    '',
    '#### Living Functionality Tree Behaviors (Report Exercised `nodeId`s in `executedBehaviors`)',
    ...behaviorLines,
  ];
}

function formatOracleSections(
  manifest,
  {
    scopedRoutes = null,
    scopedMcpServers = null,
    scopedJourneys = null,
    scopedApiSpecPath = null,
    scopedModules = null,
  } = {}
) {
  const lines = [];
  const surfaces = manifest?.surfaces || {};
  const uiRoutes = Array.isArray(scopedRoutes) ? scopedRoutes : surfaces.uiRoutes || [];
  const apiSpecPath = scopedApiSpecPath !== null ? scopedApiSpecPath : surfaces.apiSpecPath;
  const mcpServers = Array.isArray(scopedMcpServers) ? scopedMcpServers : manifest?.mcpServers || [];

  if (uiRoutes.length > 0) {
    lines.push(`- **UI Routes:** ${uiRoutes.join(', ')}`);
  }
  if (apiSpecPath) {
    lines.push(`- **API Spec Path:** \`${apiSpecPath}\``);
  }
  if (mcpServers.length > 0) {
    const names = mcpServers.map((s) => `${s.name} (${s.runtime || 'node'})`).join(', ');
    lines.push(`- **MCP Servers:** ${names}`);
  }

  const journeys = Array.isArray(scopedJourneys)
    ? scopedJourneys
    : Array.isArray(surfaces.criticalJourneys)
      ? surfaces.criticalJourneys
      : [];
  if (journeys.length > 0) {
    lines.push('', '#### Critical Journeys & Behavioral Oracle Assertions');
    for (const j of journeys) {
      if (typeof j === 'string') {
        lines.push(`- **${j}** *(default severity: blocker)*`);
        continue;
      }
      if (!j || typeof j !== 'object') continue;
      const routePart = j.route ? ` (\`${j.route}\`)` : '';
      const sevPart = j.severity ? ` [severity: \`${j.severity}\`]` : ' [severity: `blocker`]';
      const descPart = j.description ? ` — ${j.description}` : '';
      lines.push(`- **${j.name}**${routePart}${sevPart}${descPart}`);
      if (Array.isArray(j.assertions) && j.assertions.length > 0) {
        for (const assertion of j.assertions) {
          lines.push(`  - Assert: ${assertion}`);
        }
      }
    }
  }

  const effectiveTreeModules = Array.isArray(scopedModules)
    ? scopedModules
    : Array.isArray(manifest?.tree?.modules)
      ? manifest.tree.modules
      : [];
  const treeBehaviorLines = formatTreeBehaviorsSection(effectiveTreeModules);
  if (treeBehaviorLines.length > 0) {
    lines.push(...treeBehaviorLines);
  }

  const intended = Array.isArray(surfaces.intendedBehaviors) ? surfaces.intendedBehaviors : [];
  if (intended.length > 0) {
    lines.push(
      '',
      '#### Declared Intended Behaviors (DO NOT REPORT — Auto-Silenced Guardrails)'
    );
    for (const item of intended) {
      lines.push(`- ${item}`);
    }
  }

  const stubbed = Array.isArray(surfaces.stubbedCapabilities) ? surfaces.stubbedCapabilities : [];
  if (stubbed.length > 0) {
    lines.push('', '#### Sandbox Stubbed Capabilities (`HANDOFF_QA_SANDBOX=1`)');
    for (const item of stubbed) {
      lines.push(`- ${item}`);
    }
  }

  const notTestable = Array.isArray(surfaces.notTestable) ? surfaces.notTestable : [];
  if (notTestable.length > 0) {
    lines.push('', '#### Declared Not-Testable Blind Spots (Do Not Speculate About These)');
    for (const item of notTestable) {
      lines.push(`- ${item}`);
    }
  }

  return lines.join('\n');
}

function formatRubricSection() {
  return `### Proof-or-Silence 3-Tier Verdict Rubric
Every reported finding MUST include concrete tool-observed evidence from an actual \`handoff-qa\` MCP tool call (\`qa_http_probe\`, \`qa_http_fuzz\`, \`qa_sse_probe\`, \`qa_mcp_probe\`, \`qa_browser_*\`, \`qa_sandbox_logs\`) executed in this session. Unreproduced guesses, static-code speculation, or declared \`intendedBehaviors\` are automatically dropped (\`silence\`).

- **\`${QA_FINDING_TIERS.blocker.id}\` -> \`${QA_FINDING_TIERS.blocker.verdict}\`**: ${QA_FINDING_TIERS.blocker.description}
- **\`${QA_FINDING_TIERS.inconvenience.id}\` -> \`${QA_FINDING_TIERS.inconvenience.verdict}\`**: ${QA_FINDING_TIERS.inconvenience.description}
- **\`${QA_FINDING_TIERS.silence.id}\` -> \`${QA_FINDING_TIERS.silence.verdict}\`**: ${QA_FINDING_TIERS.silence.description}

### Required Structured Output
End your response with a fenced \`\`\`qa-verdict JSON block. Populate \`executedBehaviors\` with each Functionality Tree L3 behavior \`nodeId\` you actually verified (\`"pass"\` / \`"fail"\` / \`"skipped"\`) using an observed \`handoff-qa\` MCP tool in this session (unverified/toolless entries are dropped). For every reported finding, populate the structured ISO 29119-3 / Bettenburg defect fields (\`summary\`, \`expected\`, \`actual\`, \`impact\`, \`surface\`, \`suggestedPriority\`) alongside Proof-or-Silence \`tool\`, \`evidence\`, and \`repro\`:
\`\`\`qa-verdict
{
  "verdict": "PASS | PASS_WITH_NOTES | FAIL",
  "summary": "Concise 1-2 sentence summary of live sandbox verification.",
  "executedJourneys": ["Journey Name"],
  "executedBehaviors": [
    {
      "nodeId": "moduleId/featureId/behaviorId",
      "status": "pass | fail | skipped",
      "tool": "qa_http_probe"
    }
  ],
  "findings": [
    {
      "title": "Short factual title",
      "tier": "blocker | inconvenience | silence",
      "summary": "Plain-English explanation of what broke and where",
      "expected": "Expected behavior per contract or oracle assertion",
      "actual": "Actual observed behavior in the live sandbox",
      "impact": "User, operational, or security impact if unfixed",
      "surface": "ui | api | cli | mcp | engine | security",
      "suggestedPriority": "low | medium | high | critical",
      "tool": "qa_http_probe",
      "route": "/api/example",
      "moduleId": "optional-l1-module-id",
      "featureId": "optional-l2-feature-id",
      "nodeId": "optional-module/feature/behavior-id",
      "evidence": "Concrete tool-observed status code, console/log error, or DOM assertion failure",
      "repro": "Exact request or browser action sequence that reproduced it"
    }
  ]
}
\`\`\``;
}

/**
 * Build the read-only diff-scoped `stage-qa` Adversarial QA Verifier prompt.
 */
export function buildStageQaPrompt({
  item,
  project,
  session,
  manifest,
  sandbox,
  scope = null,
  browser = null,
  targetBranch = 'main',
} = {}) {
  const effectiveScope = scope || scopeQaDiffToSurfaces({ diffPaths: [], manifest });
  const diffSection =
    effectiveScope.diffPaths.length > 0
      ? effectiveScope.diffPaths.slice(0, 40).map((p) => `- \`${p}\``).join('\n')
      : '- (Full manifest scope — diff paths unavailable or broad core change)';
  const lensSection = effectiveScope.lenses
    .map((l) => `- **${l.name}** (\`${l.tools.join(', ')}\`): ${l.focus}`)
    .join('\n');
  let stageScopedModules = null;
  if (Array.isArray(effectiveScope.scopedModules) && effectiveScope.scopedModules.length > 0) {
    stageScopedModules = effectiveScope.scopedModules;
  } else if (Array.isArray(manifest?.tree?.modules) && manifest.tree.modules.length > 0) {
    if (Array.isArray(effectiveScope.moduleIds) && effectiveScope.moduleIds.length > 0) {
      stageScopedModules = filterTreeByScopes(manifest.tree, effectiveScope.moduleIds).modules;
    } else {
      stageScopedModules = manifest.tree.modules;
    }
  }
  const oracleSection = formatOracleSections(manifest, {
    scopedRoutes: effectiveScope.uiRoutes,
    scopedMcpServers: effectiveScope.mcpServers,
    scopedJourneys: effectiveScope.criticalJourneys,
    scopedApiSpecPath: effectiveScope.apiSpecPath ?? null,
    scopedModules: stageScopedModules,
  });
  const sandboxTarget = sandbox?.url
    ? `Loopback URL: \`${sandbox.url}\` (adapter: \`${sandbox.adapter || manifest?.runtime?.adapter || 'custom'}\`)`
    : `MCP stdio sandbox (adapter: \`${sandbox?.adapter || 'mcp-stdio'}\`, tempDir: \`${sandbox?.tempDir || ''}\`)`;
  const browserLine =
    browser?.available === true
      ? `Headless Chromium available (${browser.source || 'configured'}) — \`qa_browser_*\` tools enabled.`
      : `Headless Chromium unavailable (${browser?.detail || 'not configured'}) — focus on HTTP/API/SSE/MCP/log probes and do NOT fabricate UI failures.`;

  return `You are the **Adversarial QA Verifier** (\`stage-qa\`, session: ${session?.id || 'local'}) for item ${item?.id || 'unknown'}.
This stage is strictly **READ-ONLY** against the repository — do NOT edit files, run git write commands, or propose/modify tickets. Test ONLY the live ephemeral sandbox using the attached \`handoff-qa\` MCP tools.

### Target Context
- **Item:** ${item?.id || 'unknown'} — ${item?.title || ''}
- **Project:** ${project?.name || item?.project || ''} (\`${item?.project || project?.slug || ''}\`, base branch \`${targetBranch}\`)
- **Live Ephemeral Sandbox:** ${sandboxTarget}
- **Browser Runtime:** ${browserLine}
- **Active QA Plugins:** ${effectiveScope.activePlugins.join(', ') || '(default)'}

### Diff-Scoped Changed Files
${diffSection}

### Active Adversarial Lenses
${lensSection}

### Behavioral Oracle (.handoff/qa.json)
${oracleSection || '- (No additional surfaces declared beyond readiness probe.)'}

---

${formatRubricSection()}`;
}

/**
 * Build the max-1 `stage-qa-fix-1` prompt for the Implementer when `stage-qa` returns
 * verified blocking `FAIL` findings.
 */
export function buildStageQaFixPrompt({
  item,
  project,
  session,
  qaVerdict,
  qaOutput = '',
  cliPath,
  harnessId = 'agy',
  resumeChatId = '',
} = {}) {
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const authorTag = `agent:${normalizeHarnessId(harnessId, 'agy')}-orchestrator`;
  const chatIdFlag = resumeChatId ? ` --chat-id ${resumeChatId}` : '';

  const blockers = Array.isArray(qaVerdict?.blockers) ? qaVerdict.blockers : [];
  const blockerLines = blockers.map((entry, idx) => {
    const f = entry?.finding || entry || {};
    const toolTag = f.tool ? ` [tool: \`${f.tool}\`]` : '';
    const routeTag = f.route ? ` [route: \`${f.route}\`]` : '';
    const evidence = f.evidence ? `\n   - Evidence: ${f.evidence}` : '';
    const repro = f.repro ? `\n   - Repro: ${f.repro}` : '';
    return `${idx + 1}. **${f.title || f.summary || 'Verified QA blocker'}**${toolTag}${routeTag}${evidence}${repro}`;
  });
  const findingsBlock =
    blockerLines.length > 0
      ? blockerLines.join('\n')
      : String(qaOutput || '(no QA blocker details)').slice(0, 2500);

  return `You are the **QA Fixer** (\`stage-qa-fix-1\`, max 1 QA fix cycle, session: ${session?.id || 'local'}) for item ${item?.id || 'unknown'} (${project?.name || item?.project || ''}).

The Adversarial QA Verifier (\`stage-qa\`) reproduced the following **verified blocking** failure(s) against the live ephemeral sandbox:

${findingsBlock}

---

### Fix Instructions
1. Fix every verified blocking failure listed above cleanly (do NOT churn code for non-blocking UX notes).
2. Add or update unit/regression tests covering the reproduced failure(s).
3. Run the repository's tests and verification checks and confirm they pass.
4. Commit your verified fix **locally** on the active feature branch and leave the working tree clean (\`git status --porcelain\` empty). Do NOT run \`git push\`, \`gh pr create\`, or \`propose-merge\` in this stage — the Delivery stage runs next.
5. If a fix requires user approval or hits a blocker, STOP and emit \`NEEDS APPROVAL:\` plus:
   node ${cliRef} propose-update ${item?.id || 'ITEM'} --mode approval --status in_progress${chatIdFlag} --append-note 'NEEDS APPROVAL: <exact question>' --author ${authorTag}`;
}

/**
 * Build the dedicated read-only `bug-hunt` sweep prompt targeting `AGENT-<SLUG>`.
 * Supports optional L1 module or L2 `moduleId/featureId` scoping (`scopeNodeIds` / `moduleIds`)
 * and lens scoping (`lenses`) while always preserving global `intendedBehaviors`,
 * `stubbedCapabilities`, and `notTestable` rules.
 */
export function buildBugHuntPrompt({
  project,
  session,
  manifest,
  sandbox,
  browser = null,
  userMessage = '',
  moduleIds = [],
  scopeNodeIds = [],
  lenses = [],
} = {}) {
  const rawScopes = [
    ...(Array.isArray(scopeNodeIds) ? scopeNodeIds : []),
    ...(Array.isArray(moduleIds) ? moduleIds : []),
  ];
  const requestedScopes = [
    ...new Set(rawScopes.map((m) => String(m || '').trim()).filter(Boolean)),
  ];
  const requestedLensIds = Array.isArray(lenses)
    ? [...new Set(lenses.map((l) => String(l || '').trim()).filter(Boolean))]
    : [];

  let scopedRoutes = null;
  let scopedJourneys = null;
  let scopedModules = null;
  let scopedModuleSection = '';
  let effectiveLenses = [...QA_LENSES];

  if (requestedScopes.length > 0 && Array.isArray(manifest?.tree?.modules) && manifest.tree.modules.length > 0) {
    const filtered = filterTreeByScopes(manifest.tree, requestedScopes);
    if (filtered.modules.length > 0) {
      const projected = projectTreeToLegacySurfaces(filtered, null);
      scopedRoutes = projected.uiRoutes;
      scopedJourneys = projected.criticalJourneys;
      scopedModules = filtered.modules;
      const hasFeatureScopes = filtered.filteredScopes.some((s) => s.includes('/'));
      const modLines = filtered.modules.map((m) => {
        const pathsStr = Array.isArray(m.codePaths) && m.codePaths.length > 0 ? m.codePaths.join(', ') : '(none)';
        const routesStr = Array.isArray(m.routes) && m.routes.length > 0 ? m.routes.join(', ') : '(none)';
        const featScopes = filtered.filteredScopes.filter((s) => s.startsWith(`${m.id}/`));
        const isWholeModule = filtered.filteredScopes.includes(m.id);
        const featPart =
          !isWholeModule && featScopes.length > 0
            ? `; scoped features: ${m.features.map((f) => `\`${m.id}/${f.id}\` (${f.name || f.id})`).join(', ')}`
            : '';
        return `- **${m.name}** (\`${m.id}\`, risk: \`${m.risk || 'medium'}\`) — paths: \`${pathsStr}\`; routes: \`${routesStr}\`${featPart}`;
      });
      const targetNoun = hasFeatureScopes ? 'module/feature target(s)' : 'L1 module(s)';
      scopedModuleSection = `\n### Scoped Functionality Tree Modules\nFocus this bug-hunt sweep strictly on the following ${targetNoun} and tag every finding with its \`moduleId\`, \`featureId\`, and \`nodeId\` when applicable:\n${modLines.join('\n')}\n`;

      if (requestedLensIds.length === 0) {
        const modLensSet = new Set();
        for (const m of filtered.modules) {
          for (const lid of Array.isArray(m.lenses) ? m.lenses : []) modLensSet.add(lid);
          for (const feat of Array.isArray(m.features) ? m.features : []) {
            for (const beh of Array.isArray(feat.behaviors) ? feat.behaviors : []) {
              for (const lid of Array.isArray(beh.lenses) ? beh.lenses : []) modLensSet.add(lid);
            }
          }
        }
        const matchedModLenses = QA_LENSES.filter((l) => modLensSet.has(l.id));
        if (matchedModLenses.length > 0) {
          effectiveLenses = matchedModLenses;
        }
      }
    }
  } else if (requestedScopes.length > 0) {
    scopedModuleSection = `\n### Scoped Modules\nFocus this bug-hunt sweep on target(s): ${requestedScopes.map((m) => `\`${m}\``).join(', ')}.\n`;
  } else if (Array.isArray(manifest?.tree?.modules) && manifest.tree.modules.length > 0) {
    scopedModules = manifest.tree.modules;
  }

  if (requestedLensIds.length > 0) {
    const lensSet = new Set(requestedLensIds);
    const filteredLenses = QA_LENSES.filter((l) => lensSet.has(l.id));
    if (filteredLenses.length > 0) {
      effectiveLenses = filteredLenses;
    }
  }

  const oracleSection = formatOracleSections(manifest, {
    scopedRoutes,
    scopedJourneys,
    scopedModules,
  });
  const lensSection = effectiveLenses.map(
    (l) => `- **${l.name}** (\`${l.tools.join(', ')}\`): ${l.focus}`
  ).join('\n');
  const sandboxTarget = sandbox?.url
    ? `Loopback URL: \`${sandbox.url}\` (adapter: \`${sandbox.adapter || manifest?.runtime?.adapter || 'custom'}\`)`
    : `MCP stdio sandbox (adapter: \`${sandbox?.adapter || 'mcp-stdio'}\`, tempDir: \`${sandbox?.tempDir || ''}\`)`;
  const browserLine =
    browser?.available === true
      ? `Headless Chromium available (${browser.source || 'configured'}) — \`qa_browser_*\` tools enabled.`
      : `Headless Chromium unavailable (${browser?.detail || 'not configured'}) — focus on HTTP/API/SSE/MCP/log probes and do NOT fabricate UI failures.`;
  const projectSlug = project?.slug || session?.project || 'general';
  const focusNote = String(userMessage || '').trim()
    ? `\n### Operator Focus Instruction\n${String(userMessage).trim()}\n`
    : '';

  return `You are running a dedicated **Adversarial Bug-Hunt QA Sweep** (\`qa_mode: bug-hunt\`, session: ${session?.id || 'local'}) for project **${project?.name || projectSlug}** (\`${projectSlug}\`).
This sweep is strictly **READ-ONLY** against the repository — do NOT edit source files or run mutating git/shell commands. Probe ONLY the live ephemeral sandbox via the attached \`handoff-qa\` MCP tools.

### Live Ephemeral Sandbox
- **Target:** ${sandboxTarget}
- **Browser Runtime:** ${browserLine}
- **Configured QA Plugins:** ${(manifest?.plugins || []).join(', ') || '(default)'}
${scopedModuleSection}${focusNote}
### Adversarial Lenses to Run (Bounded Sweep)
${lensSection}

### Behavioral Oracle (.handoff/qa.json)
${oracleSection || '- (No additional surfaces declared beyond readiness probe.)'}

### Deduplication & Reporting Rules (Proof-or-Silence)
1. First call \`handoff_list\` for project \`${projectSlug}\` so you do NOT report duplicate bugs already tracked in the backlog.
2. Probe the live sandbox across the lenses above using \`handoff-qa\` MCP tools.
3. Report every **reproduced, deduplicated** finding with concrete tool-observed evidence **exclusively** inside your final structured \`qa-verdict\` JSON block (never create tickets or proposals directly via MCP/CLI — mutating Handoff tools are disabled in QA runs so the QA Workbench remains the single triage hub):
   - **Verified \`blocker\`** -> include in \`findings\` with \`"tier": "blocker"\`, structured fields (\`summary\`, \`expected\`, \`actual\`, \`impact\`, \`surface\`, \`suggestedPriority\`), exact \`tool\`, \`route\`, \`evidence\`, \`repro\`, and module/feature/node tags when applicable.
   - **Verified \`inconvenience\`** -> include in \`findings\` with \`"tier": "inconvenience"\`, structured fields (\`summary\`, \`expected\`, \`actual\`, \`impact\`, \`surface\`, \`suggestedPriority\`), exact \`tool\`, \`route\`, \`evidence\`, \`repro\`, and module/feature/node tags when applicable.
   - **Unverified or \`intendedBehaviors\`** -> **SILENCE** (omit from \`findings\` completely).

---

${formatRubricSection()}`;
}

function extractJsonBlock(rawText) {
  const text = String(rawText || '');
  if (!text.trim()) return null;

  // 1. Prefer explicit ```qa-verdict or ```json fenced blocks (last one wins if multiple)
  const fenceRe = /```(?:qa-verdict|json)\s*\n([\s\S]*?)```/gi;
  let match;
  let lastParsed = null;
  while ((match = fenceRe.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        lastParsed = parsed;
      }
    } catch {
      // ignore invalid JSON fence and keep searching
    }
  }
  if (lastParsed) return lastParsed;

  // 2. Try raw JSON body if the whole response is JSON
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // ignore
    }
  }

  return null;
}

function extractCitedQaTools(finding) {
  const tools = new Set();
  const addTool = (raw) => {
    const clean = String(raw || '').trim().toLowerCase();
    if (!clean) return;
    if (VALID_QA_TOOL_SET.has(clean)) {
      tools.add(clean);
      return;
    }
    const mcp = extractMcpToolInvocation({ toolName: clean });
    if (mcp?.qaMatched?.toolName && VALID_QA_TOOL_SET.has(mcp.qaMatched.toolName)) {
      tools.add(mcp.qaMatched.toolName);
    }
  };

  if (typeof finding?.tool === 'string') addTool(finding.tool);
  if (Array.isArray(finding?.tools)) {
    for (const t of finding.tools) addTool(t);
  }
  const textFields = [finding?.evidence, finding?.proof, finding?.observed, finding?.repro]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
  let m;
  QA_TOOL_MENTION_RE.lastIndex = 0;
  while ((m = QA_TOOL_MENTION_RE.exec(textFields)) !== null) {
    addTool(m[1]);
  }
  return [...tools];
}

function normalizeDeclaredVerdict(raw) {
  const clean = String(raw || '').trim().toUpperCase();
  if (clean === QA_VERDICTS.FAIL) return QA_VERDICTS.FAIL;
  if (clean === QA_VERDICTS.PASS_WITH_NOTES) return QA_VERDICTS.PASS_WITH_NOTES;
  if (clean === QA_VERDICTS.PASS) return QA_VERDICTS.PASS;
  return '';
}

/**
 * Parse a `stage-qa` or `bug-hunt` response using the Proof-or-Silence Evidence Gate
 * and FEAT-090's 3-tier rubric (`evaluateQaFindingsVerdict`).
 *
 * Guarantees:
 * - Zero observed `qa_*` tool calls (when `observedQaTools` is supplied) silences ALL findings.
 * - Evidence-free findings or findings without a verified `qa_*` tool are downgraded to `silence`.
 * - Findings matching `.handoff/qa.json` `surfaces.intendedBehaviors` are downgraded to `silence`.
 * - Only verified `blocker` findings produce `FAIL` (and max-1 `stage-qa-fix-1`).
 * - Verified `inconvenience` findings produce `PASS_WITH_NOTES` (non-blocking).
 */
export function parseQaVerdict(
  text = '',
  { intendedBehaviors = [], observedQaTools = null } = {}
) {
  const raw = String(text || '');
  const observedSet =
    observedQaTools === null || observedQaTools === undefined
      ? null
      : new Set(
          [...(observedQaTools instanceof Set ? observedQaTools : Array.isArray(observedQaTools) ? observedQaTools : [])]
            .map((t) => String(t || '').trim().toLowerCase())
            .filter((t) => VALID_QA_TOOL_SET.has(t))
        );

  const parsedJson = extractJsonBlock(raw);
  let declaredVerdict = normalizeDeclaredVerdict(parsedJson?.verdict);
  if (!declaredVerdict) {
    const explicitMatch = raw.match(
      /(?:^|\n)\s*(?:#{1,4}\s*)?(?:verdict\s*:\s*)?[*`_]*\b(PASS_WITH_NOTES|FAIL|PASS)\b[*`_]*/i
    );
    if (explicitMatch) {
      declaredVerdict = normalizeDeclaredVerdict(explicitMatch[1]);
    }
  }

  const rawFindings = Array.isArray(parsedJson?.findings) ? parsedJson.findings : [];
  const hasObservedTelemetry = observedSet !== null;
  const zeroObservedTools = hasObservedTelemetry && observedSet.size === 0;

  const normalizedFindings = rawFindings.map((f) => {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      return { verified: false, raw: f };
    }
    const normFields = normalizeQaBugReportFields(f);
    const evidenceText = normFields.evidence;
    const reproText = normFields.repro;
    const citedTools = extractCitedQaTools(f);
    const matchesObservedTool =
      !hasObservedTelemetry ||
      (observedSet.size > 0 && citedTools.some((t) => observedSet.has(t)));
    const hasConcreteEvidence =
      !zeroObservedTools &&
      f.verified !== false &&
      evidenceText.length >= 8 &&
      citedTools.length > 0 &&
      matchesObservedTool;

    const moduleId = normFields.moduleId;
    const featureId = normFields.featureId;
    const nodeId = normFields.nodeId;

    const normalized = {
      ...f,
      summary: normFields.summary,
      expected: normFields.expected,
      actual: normFields.actual,
      impact: normFields.impact,
      surface: normFields.surface,
      suggestedPriority: normFields.suggestedPriority,
      tool: citedTools[0] || normFields.tool,
      tools: citedTools,
      evidence: evidenceText,
      repro: reproText,
      verified: hasConcreteEvidence,
    };
    delete normalized.suggested_priority;
    if (moduleId) normalized.moduleId = moduleId;
    else delete normalized.moduleId;
    if (featureId) normalized.featureId = featureId;
    else delete normalized.featureId;
    if (nodeId) normalized.nodeId = nodeId;
    else delete normalized.nodeId;
    return normalized;
  });

  const evaluated = evaluateQaFindingsVerdict(normalizedFindings, { intendedBehaviors });

  const rawJourneys = Array.isArray(parsedJson?.executedJourneys)
    ? parsedJson.executedJourneys
    : [];
  const executedJourneys = zeroObservedTools
    ? []
    : rawJourneys
        .map((j) => (typeof j === 'string' ? j.trim() : ''))
        .filter(Boolean);

  const executedBehaviors =
    observedSet && observedSet.size > 0
      ? normalizeQaExecutedBehaviors(parsedJson?.executedBehaviors, {
          observedTools: observedSet,
        })
      : [];

  return {
    verdict: evaluated.verdict,
    declaredVerdict: declaredVerdict || evaluated.verdict,
    blockers: evaluated.blockers,
    inconveniences: evaluated.inconveniences,
    silenced: evaluated.silenced,
    counts: evaluated.counts,
    executedJourneys,
    executedBehaviors,
    observedQaTools: observedSet ? [...observedSet] : [],
    hasToolEvidence: hasObservedTelemetry ? observedSet.size > 0 : null,
    summary: typeof parsedJson?.summary === 'string' ? parsedJson.summary.trim() : '',
  };
}
