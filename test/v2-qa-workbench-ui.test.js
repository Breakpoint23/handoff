import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  QA_WORKBENCH_LENSES,
  QA_TREE_FILTERS,
  QA_SURFACE_FILTERS,
  isQaSession,
  normalizeQaOnboardingBadge,
  computeProjectQaRollup,
  computeQaNavBadgeCount,
  buildFunctionalityTreeViewModel,
  flattenVisibleTreeNodes,
  resolveTreeKeyAction,
  renderQaOverviewHtml,
  renderProjectQaWorkbenchHtml,
} from '../public/js/modules/qa-workbench.js';
import {
  renderBlindSpotsDrawerHtml,
  renderVisualHierarchyMapHtml,
} from '../public/js/modules/qa-tree-visuals.js';
import {
  QA_FINDING_SEGMENTS,
  classifyFindingSegment,
  filterQaFindings,
  computeDefaultTicketDraft,
  renderFindingsMasterDetailHtml,
} from '../public/js/modules/qa-findings-ui.js';
import {
  mergeQaAgentMessages,
  renderQaAgentPaneHtml,
} from '../public/js/modules/qa-agent-pane.js';
import {
  createQaWorkbenchState,
  resolveQaStreamItemIds,
  createQaWorkbenchController,
} from '../public/js/modules/qa-workbench-controller.js';

function makeSampleTreeSnapshot() {
  return {
    schemaVersion: 2,
    modules: [
      {
        id: 'auth',
        nodeId: 'auth',
        name: 'Authentication',
        description: 'Login, sessions, and 2FA',
        risk: 'high',
        codePaths: ['src/core/auth.js', 'src/routes/auth.js'],
        routes: ['/api/auth/login', '/api/auth/2fa'],
        lenses: ['api-auth-sse-fuzzer'],
        features: [
          {
            id: 'login',
            nodeId: 'auth/login',
            name: 'Password Login',
            route: '/api/auth/login',
            codePaths: ['src/routes/auth.js'],
            risk: 'high',
            behaviors: [
              {
                id: 'valid-login',
                nodeId: 'auth/login/valid-login',
                title: 'Valid credentials return session cookie',
                kind: 'assertion',
                partition: 'happy',
                severity: 'blocker',
                risk: 'high',
              },
              {
                id: 'rate-limit',
                nodeId: 'auth/login/rate-limit',
                title: '429 returned after excessive attempts is expected',
                kind: 'intended_behavior',
                partition: 'boundary',
                severity: 'inconvenience',
                risk: 'low',
              },
              {
                id: 'oauth-sso',
                nodeId: 'auth/login/oauth-sso',
                title: 'External IdP redirect flow',
                kind: 'not_testable',
                partition: 'auth',
                severity: 'inconvenience',
                risk: 'low',
              },
            ],
          },
        ],
      },
      {
        id: 'board',
        nodeId: 'board',
        name: 'Task Board',
        description: 'Kanban drag and status updates',
        risk: 'medium',
        codePaths: ['public/js/app.js'],
        routes: ['/'],
        lenses: ['ui-theme-console-csp', 'fresh-first-run-explorer'],
        features: [
          {
            id: 'cards',
            nodeId: 'board/cards',
            name: 'Board Cards',
            route: '/',
            risk: 'medium',
            behaviors: [
              {
                id: 'render-cards',
                nodeId: 'board/cards/render-cards',
                title: 'Cards render without console errors',
                kind: 'assertion',
                partition: 'happy',
                severity: 'blocker',
                risk: 'medium',
              },
              {
                id: 'stubbed-email',
                nodeId: 'board/cards/stubbed-email',
                title: 'Email notification transport is stubbed in sandbox',
                kind: 'stubbed',
                partition: 'happy',
                severity: 'inconvenience',
                risk: 'low',
              },
            ],
          },
        ],
      },
    ],
  };
}

test('FEAT-096 onboarding badge normalization & All-Projects QA rollup math', () => {
  assert.equal(QA_WORKBENCH_LENSES.length, 3);
  assert.equal(QA_TREE_FILTERS.length, 6);

  assert.equal(normalizeQaOnboardingBadge('not_configured').label, 'Not Configured');
  assert.equal(normalizeQaOnboardingBadge('unconfigured').ctaMode, 'bootstrap');
  assert.equal(normalizeQaOnboardingBadge('invalid').label, 'Invalid Manifest');
  assert.equal(normalizeQaOnboardingBadge('invalid').tone, 'danger');
  assert.equal(normalizeQaOnboardingBadge('v1').label, 'v1 Legacy');
  assert.equal(normalizeQaOnboardingBadge('v1_legacy').ctaMode, 'upgrade_v2');
  assert.equal(normalizeQaOnboardingBadge('v2').label, 'v2 Tree');
  assert.equal(normalizeQaOnboardingBadge('ready').tone, 'ok');

  // Fallback inference from state when onboardingStatus omitted
  assert.equal(normalizeQaOnboardingBadge('', { manifest_present: false }).status, 'unconfigured');
  assert.equal(
    normalizeQaOnboardingBadge('', { manifest_present: true, manifest_valid: false }).status,
    'invalid'
  );
  assert.equal(
    normalizeQaOnboardingBadge('', { manifest_present: true, manifest_valid: true, schema_version: 1 })
      .status,
    'v1_legacy'
  );
  assert.equal(
    normalizeQaOnboardingBadge('', { manifest_present: true, manifest_valid: true, schema_version: 2 })
      .status,
    'ready'
  );

  // Honest metrics: executedBehaviors compute verifiedPct; completenessPct reads from tree_snapshot.completeness
  const fromRun = computeProjectQaRollup({
    project: { slug: 'alpha', name: 'Alpha', color: '#10b981' },
    onboardingStatus: 'ready',
    state: {
      detected_adapter: 'node-http',
      stale_unknown_base: false,
      tree_snapshot: {
        ...makeSampleTreeSnapshot(),
        completeness: { completenessPct: 84, blindSpotCount: 3 },
      },
    },
    latestRun: {
      verdict: 'FAIL',
      coverage_matrix: {
        executedBehaviors: [
          { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
          { nodeId: 'board/cards/render-cards', status: 'fail', tool: 'qa_browser_snapshot' },
        ],
      },
    },
    counts: { openBlockers: 2, openInconveniences: 1, openFindings: 3, openComments: 4, applyingComments: 1 },
    staleness: { summary: { total: 4, stale: 1, fresh: 3 }, staleUnknownBase: false },
  });
  assert.equal(fromRun.completenessPct, 84);
  assert.equal(fromRun.blindSpotCount, 3);
  assert.equal(fromRun.verifiedPct, 50);
  assert.equal(fromRun.verifiedCount, 1);
  assert.equal(fromRun.totalAssertions, 2);
  assert.equal(fromRun.verificationSource, 'executed_behaviors');
  assert.equal(fromRun.openBlockers, 2);
  assert.equal(fromRun.staleModules, 1);
  assert.equal(fromRun.openComments, 4);
  assert.equal(fromRun.applyingComments, 1);

  // Untested tree MUST honestly report verifiedPct === 0 (never inflated from declaration ratio)
  const fromTree = computeProjectQaRollup({
    project: { slug: 'beta', name: 'Beta', color: '#6366f1' },
    onboardingStatus: 'ready',
    state: {
      tree_snapshot: {
        ...makeSampleTreeSnapshot(),
        completeness: { completenessPct: 42, blindSpotCount: 7 },
      },
      stale_unknown_base: true,
    },
    latestRun: null,
    counts: { openBlockers: 0 },
    staleness: { summary: { total: 2, stale: 2, fresh: 0 }, staleUnknownBase: true },
  });
  assert.equal(fromTree.completenessPct, 42);
  assert.equal(fromTree.verifiedPct, 0);
  assert.equal(fromTree.verificationSource, 'untested');
  assert.equal(fromTree.staleUnknownBase, true);

  // All-Projects overview HTML renders all 3 onboarding states, honest dual metrics & CTAs
  const overviewHtml = renderQaOverviewHtml({
    overview: {
      qaPluginsEnabled: true,
      projects: [
        {
          project: { slug: 'newproj', name: 'New Proj', color: '#6366f1' },
          onboardingStatus: 'unconfigured',
          state: { detected_adapter: 'vite-spa' },
          counts: { openBlockers: 0 },
          staleness: { summary: { total: 0, stale: 0 } },
        },
        {
          project: { slug: 'legacy', name: 'Legacy App', color: '#f59e0b' },
          onboardingStatus: 'v1_legacy',
          state: { detected_adapter: 'node-http' },
          counts: { openBlockers: 1 },
          staleness: { summary: { total: 1, stale: 1 } },
        },
        {
          project: { slug: 'handoff', name: 'Handoff', color: '#10b981' },
          onboardingStatus: 'ready',
          state: {
            detected_adapter: 'node-http',
            tree_snapshot: {
              ...makeSampleTreeSnapshot(),
              completeness: { completenessPct: 92, blindSpotCount: 1 },
            },
          },
          latestRun: {
            verdict: 'PASS',
            coverage_matrix: {
              executedBehaviors: [
                { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
              ],
            },
          },
          counts: { openBlockers: 0, openComments: 2, applyingComments: 1 },
          staleness: { summary: { total: 2, stale: 0 }, staleUnknownBase: false },
        },
      ],
    },
    runners: { onlineRunners: 1 },
    qaPluginsEnabled: true,
  });

  assert.ok(overviewHtml.includes('Not Configured'));
  assert.ok(overviewHtml.includes('Generate Tree'));
  assert.ok(overviewHtml.includes('data-qa-apply-mode="bootstrap"'));
  assert.ok(overviewHtml.includes('v1 Legacy'));
  assert.ok(overviewHtml.includes('Upgrade to v2'));
  assert.ok(overviewHtml.includes('data-qa-apply-mode="upgrade_v2"'));
  assert.ok(overviewHtml.includes('v2 Tree'));
  assert.ok(overviewHtml.includes('vite-spa'));
  assert.ok(overviewHtml.includes('Tree Completeness'));
  assert.ok(overviewHtml.includes('QA Verified'));
  assert.ok(overviewHtml.includes('92%'));
  assert.ok(overviewHtml.includes('50%'));
  assert.ok(overviewHtml.includes('0% (Untested)'));
  assert.ok(overviewHtml.includes('2 open · 1 applying'));
});

test('FEAT-096 computeQaNavBadgeCount scopes open Confirmed Blockers and live QA runs by project', () => {
  const overview = {
    projects: [
      { project: { slug: 'alpha' }, counts: { openBlockers: 2 } },
      { project: { slug: 'beta' }, counts: { openBlockers: 1 } },
    ],
  };
  const activeSessions = [
    { id: 's1', project: 'alpha', status: 'running', metadata: { qa_mode: 'bug-hunt' } },
    { id: 's2', project: 'beta', status: 'queued', metadata: { stage: 'qa' } },
    { id: 's3', project: 'alpha', status: 'running', metadata: { stage: 'implement' } },
    { id: 's4', project: 'alpha', status: 'completed', metadata: { qa_mode: 'bug-hunt' } },
  ];

  assert.deepEqual(computeQaNavBadgeCount({ overview, activeProject: 'all', activeSessions }), {
    total: 5,
    blockers: 3,
    liveRuns: 2,
  });
  assert.deepEqual(computeQaNavBadgeCount({ overview, activeProject: 'alpha', activeSessions }), {
    total: 3,
    blockers: 2,
    liveRuns: 1,
  });
  assert.deepEqual(computeQaNavBadgeCount({ overview, activeProject: 'beta', activeSessions }), {
    total: 2,
    blockers: 1,
    liveRuns: 1,
  });
});

test('FEAT-096 Functionality Tree search, all 6 filter pills, staleness & dangling paths', () => {
  const treeSnapshot = makeSampleTreeSnapshot();
  const staleness = {
    staleUnknownBase: false,
    staleModuleIds: ['auth'],
    freshModuleIds: ['board'],
    modulesById: {
      auth: { moduleId: 'auth', status: 'stale', stale: true, changedPaths: ['src/routes/auth.js'] },
      board: { moduleId: 'board', status: 'fresh', stale: false, changedPaths: [] },
    },
  };
  const findings = [
    {
      id: 'f-1',
      tier: 'blocker',
      status: 'open',
      module_id: 'auth',
      feature_id: 'login',
      node_id: 'auth/login/valid-login',
      title: 'Cookie missing Secure flag',
    },
  ];
  const comments = [
    { id: 'c-1', node_id: 'board/cards', status: 'open', comment: 'Add drag-drop assertion' },
  ];
  const danglingCodePaths = [
    { nodeId: 'auth', moduleId: 'auth', codePath: 'src/routes/old-auth.js', reason: 'missing' },
  ];
  const latestRun = { scope_module_ids: ['auth'], verdict: 'FAIL' };
  const state = { last_qa_sha: '', module_qa_shas: { auth: 'abc123' } };

  // Filter: failing -> keeps only auth -> login -> valid-login chain
  const failingVm = buildFunctionalityTreeViewModel({
    treeSnapshot,
    staleness,
    findings,
    comments,
    danglingCodePaths,
    latestRun,
    state,
    filter: 'failing',
  });
  assert.deepEqual(
    failingVm.modules.map((m) => m.id),
    ['auth']
  );
  assert.deepEqual(
    failingVm.modules[0].children[0].children.map((b) => b.id),
    ['valid-login']
  );
  assert.equal(failingVm.byNodeId.auth.danglingCodePaths.length, 1);

  // Filter: stale -> keeps auth only
  const staleVm = buildFunctionalityTreeViewModel({
    treeSnapshot,
    staleness,
    findings,
    comments,
    latestRun,
    state,
    filter: 'stale',
  });
  assert.deepEqual(
    staleVm.modules.map((m) => m.id),
    ['auth']
  );

  // Filter: untested -> board has no run coverage
  const untestedVm = buildFunctionalityTreeViewModel({
    treeSnapshot,
    staleness,
    findings,
    comments,
    latestRun,
    state,
    filter: 'untested',
  });
  assert.deepEqual(
    untestedVm.modules.map((m) => m.id),
    ['board']
  );

  // Filter: not_testable -> keeps auth -> login -> oauth-sso
  const notTestableVm = buildFunctionalityTreeViewModel({
    treeSnapshot,
    staleness,
    findings,
    comments,
    latestRun,
    state,
    filter: 'not_testable',
  });
  assert.deepEqual(
    notTestableVm.modules.map((m) => m.id),
    ['auth']
  );
  assert.deepEqual(
    notTestableVm.modules[0].children[0].children.map((b) => b.id),
    ['oauth-sso']
  );

  // Filter: commented -> keeps board -> cards
  const commentedVm = buildFunctionalityTreeViewModel({
    treeSnapshot,
    staleness,
    findings,
    comments,
    latestRun,
    state,
    filter: 'commented',
  });
  assert.deepEqual(
    commentedVm.modules.map((m) => m.id),
    ['board']
  );

  // Search query preserves ancestor path to matching behavior
  const searchVm = buildFunctionalityTreeViewModel({
    treeSnapshot,
    staleness,
    findings,
    comments,
    latestRun,
    state,
    query: 'oauth',
  });
  assert.deepEqual(
    searchVm.modules.map((m) => m.id),
    ['auth']
  );
  assert.deepEqual(
    searchVm.modules[0].children[0].children.map((b) => b.id),
    ['oauth-sso']
  );
});

test('FEAT-096 W3C APG tree keyboard navigation transitions (ArrowUp/Down/Left/Right, Home, End, *)', () => {
  const vm = buildFunctionalityTreeViewModel({ treeSnapshot: makeSampleTreeSnapshot() });

  // Initially collapsed: only L1 modules visible
  const collapsed = flattenVisibleTreeNodes(vm.modules, new Set());
  assert.deepEqual(
    collapsed.map((n) => n.nodeId),
    ['auth', 'board']
  );

  // ArrowRight on closed branch expands it without moving focus
  assert.deepEqual(resolveTreeKeyAction(collapsed, 'auth', 'ArrowRight'), {
    handled: true,
    focusNodeId: 'auth',
    expandNodeId: 'auth',
  });

  // `*` expands all sibling branches at level 1
  assert.deepEqual(resolveTreeKeyAction(collapsed, 'auth', '*'), {
    handled: true,
    focusNodeId: 'auth',
    expandNodeIds: ['auth', 'board'],
  });

  // Expand auth + auth/login
  const expanded = flattenVisibleTreeNodes(vm.modules, new Set(['auth', 'auth/login']));
  assert.deepEqual(
    expanded.map((n) => n.nodeId),
    [
      'auth',
      'auth/login',
      'auth/login/valid-login',
      'auth/login/rate-limit',
      'auth/login/oauth-sso',
      'board',
    ]
  );

  // ArrowRight on open branch moves focus to first child
  assert.deepEqual(resolveTreeKeyAction(expanded, 'auth', 'ArrowRight'), {
    handled: true,
    focusNodeId: 'auth/login',
  });

  // ArrowDown / ArrowUp / Home / End
  assert.deepEqual(resolveTreeKeyAction(expanded, 'auth/login', 'ArrowDown'), {
    handled: true,
    focusNodeId: 'auth/login/valid-login',
  });
  assert.deepEqual(resolveTreeKeyAction(expanded, 'auth/login', 'ArrowUp'), {
    handled: true,
    focusNodeId: 'auth',
  });
  assert.deepEqual(resolveTreeKeyAction(expanded, 'board', 'Home'), {
    handled: true,
    focusNodeId: 'auth',
  });
  assert.deepEqual(resolveTreeKeyAction(expanded, 'auth', 'End'), {
    handled: true,
    focusNodeId: 'board',
  });

  // ArrowLeft on open branch collapses it; on leaf moves to parent
  assert.deepEqual(resolveTreeKeyAction(expanded, 'auth/login', 'ArrowLeft'), {
    handled: true,
    focusNodeId: 'auth/login',
    collapseNodeId: 'auth/login',
  });
  assert.deepEqual(resolveTreeKeyAction(expanded, 'auth/login/valid-login', 'ArrowLeft'), {
    handled: true,
    focusNodeId: 'auth/login',
  });

  // Unhandled key returns handled: false
  assert.deepEqual(resolveTreeKeyAction(expanded, 'auth', 'a'), { handled: false });
});

test('FEAT-096 Project QA Workbench comments (open/applying/applied), findings triage, QA chat & strict XSS escaping', () => {
  const xss = '<img src=x onerror="alert(1)"><script>evil()</script>';
  const projectQa = {
    project: { slug: 'handoff', name: `Handoff ${xss}`, color: 'javascript:alert(1)' },
    onboardingStatus: 'ready',
    qaPluginsEnabled: true,
    state: {
      manifest_present: true,
      manifest_valid: true,
      schema_version: 2,
      stale_unknown_base: true,
      tree_snapshot: makeSampleTreeSnapshot(),
      dangling_code_paths: [{ nodeId: 'auth', moduleId: 'auth', codePath: `bad/${xss}`, reason: 'missing' }],
    },
    staleness: {
      staleUnknownBase: true,
      staleModuleIds: ['auth', 'board'],
      modulesById: {
        auth: { moduleId: 'auth', status: 'stale_unknown_base', stale: true, changedPaths: [] },
        board: { moduleId: 'board', status: 'stale_unknown_base', stale: true, changedPaths: [] },
      },
      summary: { total: 2, stale: 2, fresh: 0, staleUnknownBase: true },
    },
    runs: [
      {
        id: 'run-1',
        mode: 'bug_hunt',
        verdict: 'FAIL',
        branch: 'feat/test',
        item_id: 'AGENT-HANDOFF',
        scope_module_ids: ['auth'],
        summary: `Run found issue ${xss}`,
        coverage_summary: { testedCount: 4, notTestableCount: 1, summary: '4 tested, 0 stubbed, 1 cannot be tested' },
      },
    ],
    findings: [
      {
        id: 'f-block',
        tier: 'blocker',
        status: 'open',
        module_id: 'auth',
        feature_id: 'login',
        node_id: 'auth/login/valid-login',
        title: `Blocker ${xss}`,
        tool: 'qa_http_probe',
        route: '/api/auth/login',
        evidence: `HTTP 500 ${xss}`,
        repro: `POST /api/auth/login ${xss}`,
      },
      {
        id: 'f-ux',
        tier: 'inconvenience',
        status: 'dismissed',
        module_id: 'board',
        title: 'Minor padding shift',
        tool: 'qa_browser_snapshot',
        route: '/',
        evidence: '4px misalignment',
        repro: 'Open / at 390px',
      },
    ],
    comments: [
      { id: 'c-open', node_id: 'auth', status: 'open', comment: `Open note ${xss}` },
      { id: 'c-applying', node_id: 'auth', status: 'applying', apply_item_id: 'FEAT-101', comment: 'Applying note' },
      { id: 'c-applied', node_id: 'auth', status: 'applied', comment: 'Applied note' },
    ],
  };

  // 1. Functionality Tree tab: comment states (open deletable, applying locked with item jump, applied resolved) + Apply 1 Comment + 1 applying + collapsible technical metadata
  const inspectorHtml = renderProjectQaWorkbenchHtml({
    projectQa,
    uiState: {
      selectedNodeId: 'auth',
      focusedNodeId: 'auth',
      expandedIds: new Set(['auth', 'auth/login']),
      activeTab: 'tree',
    },
    runners: { onlineRunners: 1 },
  });
  assert.ok(inspectorHtml.includes('role="tree"'));
  assert.ok(inspectorHtml.includes('role="treeitem"'));
  assert.ok(inspectorHtml.includes('aria-expanded="true"'));
  assert.ok(inspectorHtml.includes('aria-selected="true"'));
  assert.ok(inspectorHtml.includes('Apply 1 Comment'));
  assert.ok(inspectorHtml.includes('1 applying'));
  assert.ok(inspectorHtml.includes('Unknown Base'));
  assert.ok(inspectorHtml.includes('data-qa-delete-comment="c-open"'));
  assert.equal(inspectorHtml.includes('data-qa-delete-comment="c-applying"'), false, 'applying comments must not expose delete button');
  assert.ok(inspectorHtml.includes('data-qa-open-item="FEAT-101"'));
  assert.ok(inspectorHtml.includes('qa-comment-status-applied'));
  assert.ok(inspectorHtml.includes('Dangling Code Paths'));
  assert.ok(inspectorHtml.includes('data-qa-tech-details="true" open'));
  assert.equal(inspectorHtml.includes('<script>evil()</script>'), false);
  assert.equal(inspectorHtml.includes('<img src=x'), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(inspectorHtml), false, 'Rendered HTML must have zero inline on* handlers');

  // 2. Findings & Tickets tab: segmented master-detail + structured Bug Report + Ticket Generator + secondary actions
  const findingsHtml = renderProjectQaWorkbenchHtml({
    projectQa,
    uiState: {
      selectedNodeId: 'auth',
      expandedIds: new Set(['auth']),
      activeTab: 'findings',
      findingsSegment: 'open',
    },
    runners: { onlineRunners: 1 },
  });
  assert.ok(findingsHtml.includes('data-qa-findings-segment="open"'));
  assert.ok(findingsHtml.includes('data-qa-findings-segment="ticketed"'));
  assert.ok(findingsHtml.includes('data-qa-findings-segment="triaged"'));
  assert.ok(findingsHtml.includes('Bug Explanation &amp; Impact'));
  assert.ok(findingsHtml.includes('Expected vs. Actual'));
  assert.ok(findingsHtml.includes('Reproduction Steps'));
  assert.ok(findingsHtml.includes('Verified Tool Evidence'));
  assert.ok(findingsHtml.includes('Unified Ticket Generator'));
  assert.ok(findingsHtml.includes('Create Bug Ticket'));
  assert.ok(findingsHtml.includes('Mark Intended Behavior'));
  assert.ok(findingsHtml.includes('Re-verify'));
  assert.ok(findingsHtml.includes('Dismiss'));
  assert.ok(findingsHtml.includes('data-qa-jump-node="auth/login/valid-login"'));
  assert.equal(findingsHtml.includes('<script>evil()</script>'), false);
  assert.equal(findingsHtml.includes('<img src=x'), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(findingsHtml.replace(/"[^"]*"/g, '""')), false);

  // Triaged segment exposes Reopen action on dismissed finding
  const triagedHtml = renderProjectQaWorkbenchHtml({
    projectQa,
    uiState: {
      selectedNodeId: 'auth',
      activeTab: 'findings',
      findingsSegment: 'triaged',
    },
    runners: { onlineRunners: 1 },
  });
  assert.ok(triagedHtml.includes('Reopen'));

  // 3. Dedicated QA Agent tab + kill-switch disabled state
  const chatHtml = renderProjectQaWorkbenchHtml({
    projectQa: { ...projectQa, qaAgentItemId: 'QA-HANDOFF', qaPluginsEnabled: false },
    uiState: {
      selectedNodeId: 'auth',
      expandedIds: new Set(['auth']),
      activeTab: 'agent',
      agentScopeOpen: true,
      composerModules: ['auth'],
      composerLenses: ['api-auth-sse-fuzzer'],
    },
    liveFeed: [{ sender: 'QA Agent', kind: 'text', text: `Live event ${xss}` }],
    qaPluginsEnabled: false,
  });
  assert.ok(chatHtml.includes('Live QA-HANDOFF Stream'));
  assert.ok(chatHtml.includes('Run History (1)'));
  assert.ok(chatHtml.includes('Ask QA Agent / Run Targeted Check'));
  assert.ok(chatHtml.includes('QA Plugins Disabled'));
  assert.ok(chatHtml.includes('data-qa-toggle-composer-module="auth"'));
  assert.ok(chatHtml.includes('data-qa-toggle-composer-lens="api-auth-sse-fuzzer"'));
  assert.equal(chatHtml.includes('<script>evil()</script>'), false);
  assert.equal(chatHtml.includes('<img src=x'), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(chatHtml), false);
});

test('FEAT-096 static wiring checks: index.html QA nav, api.js QA endpoints, and strict CSP', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const apiJs = fs.readFileSync(path.resolve('public/js/api.js'), 'utf8');
  const qaJs = fs.readFileSync(path.resolve('public/js/modules/qa-workbench.js'), 'utf8');
  const findingsJs = fs.readFileSync(path.resolve('public/js/modules/qa-findings-ui.js'), 'utf8');
  const agentPaneJs = fs.readFileSync(path.resolve('public/js/modules/qa-agent-pane.js'), 'utf8');

  assert.ok(indexHtml.includes('id="navQa"'));
  assert.ok(indexHtml.includes('data-view="qa"'));
  assert.ok(indexHtml.includes('id="qaAlertBadge"'));
  assert.ok(indexHtml.includes('id="bottomNavQa"'));
  assert.ok(indexHtml.includes('id="mobileQaBadge"'));
  assert.ok(indexHtml.includes('id="btnSheetQaView"'));

  for (const method of [
    'getQaOverview',
    'getProjectQa',
    'triggerQaBugHunt',
    'triageQaFinding',
    'createQaComment',
    'deleteQaComment',
    'applyQaTree',
  ]) {
    assert.ok(apiJs.includes(`${method}:`), `public/js/api.js must expose api.${method}`);
  }
  assert.ok(apiJs.includes('qaMessagesLimit'), 'api.getProjectQa must support qaMessagesLimit');

  for (const [name, src] of [
    ['qa-workbench.js', qaJs],
    ['qa-findings-ui.js', findingsJs],
    ['qa-agent-pane.js', agentPaneJs],
  ]) {
    assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(src), false, `${name} must have zero inline on* handlers`);
  }
});

test('FEAT-096 review fix: unmapped/root-level comments stay visible when a tree node is selected', () => {
  const html = renderProjectQaWorkbenchHtml({
    projectQa: {
      project: { slug: 'handoff', name: 'Handoff' },
      onboardingStatus: 'ready',
      state: {
        manifest_present: true,
        manifest_valid: true,
        schema_version: 2,
        tree_snapshot: makeSampleTreeSnapshot(),
      },
      comments: [
        { id: 'c-node', node_id: 'auth', node_path: 'auth', status: 'open', comment: 'Auth module note' },
        { id: 'c-root', node_id: '', node_path: 'root', status: 'open', comment: 'Root intended guardrail' },
        { id: 'c-orphan', node_id: 'deleted-mod', node_path: 'deleted-mod', status: 'open', comment: 'Orphan node note' },
      ],
    },
    uiState: {
      selectedNodeId: 'auth',
      focusedNodeId: 'auth',
      expandedIds: new Set(['auth']),
      activeTab: 'tree',
    },
  });

  assert.ok(html.includes('Auth module note'));
  assert.ok(html.includes('Project-Level &amp; Unmapped Comments (2)'));
  assert.ok(html.includes('Root intended guardrail'));
  assert.ok(html.includes('Orphan node note'));
  assert.ok(html.includes('data-qa-delete-comment="c-root"'));
  assert.ok(html.includes('data-qa-delete-comment="c-orphan"'));
});

test('FEAT-108 dedicated QA-<SLUG> streaming: subscribes strictly to QA-<SLUG> + stage-qa tickets (never AGENT-<SLUG>) and preserves focus', async () => {
  assert.equal(isQaSession({ metadata: { qa_mode: 'bug-hunt' } }), true);
  assert.equal(isQaSession({ metadata: { stage: 'qa' } }), true);
  assert.equal(isQaSession({ metadata: { stage: 'implement' } }), false);

  const itemIds = resolveQaStreamItemIds({
    projectSlug: 'handoff',
    qaAgentItemId: 'QA-HANDOFF',
    activeSessions: [
      { id: 's-qa-ticket', project: 'handoff', item_id: 'FEAT-096', status: 'running', metadata: { stage: 'qa' } },
      { id: 's-legacy-agent', project: 'handoff', item_id: 'AGENT-HANDOFF', status: 'running', metadata: { qa_mode: 'bug-hunt' } },
      { id: 's-other-proj', project: 'other', item_id: 'FEAT-100', status: 'running', metadata: { stage: 'qa' } },
      { id: 's-non-qa', project: 'handoff', item_id: 'FEAT-097', status: 'running', metadata: { stage: 'implement' } },
    ],
  });
  assert.deepEqual(itemIds, ['FEAT-096', 'QA-HANDOFF']);
  assert.equal(itemIds.includes('AGENT-HANDOFF'), false, 'QA stream must never subscribe to AGENT-<SLUG>');

  // Falls back cleanly to getQaAgentItemId(slug) when qaAgentItemId omitted
  assert.deepEqual(resolveQaStreamItemIds({ projectSlug: 'my-app', activeSessions: [] }), ['QA-MY-APP']);
  assert.deepEqual(resolveQaStreamItemIds({ projectSlug: 'general', activeSessions: [] }), []);

  // Full controller verification: QA-<SLUG> direct stream, non-QA ticket filtering, focus restoration on Enter/SSE, and single-fetch qa_updated
  let overviewCalls = 0;
  let projectQaCalls = 0;
  let streamSubscriptions = [];
  let latestStreamHandlers = null;
  let focusedIds = [];

  const treeItemEl = {
    dataset: { qaNodeId: 'auth' },
    matches: (sel) => sel === '[role="treeitem"][data-qa-node-id]',
    focus: () => focusedIds.push('auth'),
  };
  const listeners = new Map();
  const mockContainer = {
    innerHTML: '',
    ownerDocument: { activeElement: treeItemEl },
    contains: (el) => el === treeItemEl,
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '[role="treeitem"][data-qa-node-id]' ? [treeItemEl] : []),
    addEventListener: (ev, fn) => listeners.set(ev, fn),
  };

  const appState = {
    view: 'qa',
    project: 'handoff',
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    config: { features: { qaPlugins: true } },
    runners: {
      onlineRunners: 1,
      active: [
        { id: 's-stage-qa', project: 'handoff', item_id: 'FEAT-096', status: 'running', metadata: { stage: 'qa' } },
      ],
    },
    qa: createQaWorkbenchState(),
  };

  const projectQaPayload = {
    project: { slug: 'handoff', name: 'Handoff' },
    qaPluginsEnabled: true,
    onboardingStatus: 'ready',
    qaAgentItemId: 'QA-HANDOFF',
    qaMessages: [],
    state: {
      manifest_present: true,
      manifest_valid: true,
      schema_version: 2,
      tree_snapshot: makeSampleTreeSnapshot(),
    },
    staleness: { summary: { total: 2, stale: 0, fresh: 2 }, modulesById: {} },
    runs: [],
    findings: [],
    comments: [],
  };

  const controller = createQaWorkbenchController({
    api: {
      getQaOverview: async () => {
        overviewCalls += 1;
        return { ok: true, qaPluginsEnabled: true, projects: [] };
      },
      getProjectQa: async () => {
        projectQaCalls += 1;
        return projectQaPayload;
      },
    },
    connectMultiItemStream: (ids, handlers) => {
      streamSubscriptions.push(ids);
      latestStreamHandlers = handlers;
      return { close: () => {}, isClosed: () => false, reconnect: () => {} };
    },
    getState: () => appState,
    getContainer: () => mockContainer,
  });

  await controller.refreshView({ slug: 'handoff' });
  assert.deepEqual(streamSubscriptions[0], ['FEAT-096', 'QA-HANDOFF']);
  assert.equal(appState.qa.activeTab, 'tree', 'Zero open findings defaults to Functionality Tree tab');
  assert.equal(overviewCalls, 1);
  assert.equal(projectQaCalls, 1);

  // Incoming message on dedicated QA-HANDOFF channel enters liveFeed directly without metadata filter
  latestStreamHandlers.message({
    message: { id: 'm-qa-1', item_id: 'QA-HANDOFF', sender_name: 'qa-agent', content: 'Checking /api/health' },
  });
  assert.equal(appState.qa.liveFeedByProject.handoff.length, 1);
  assert.equal(appState.qa.liveFeedByProject.handoff[0].id, 'm-qa-1');

  // Incoming unrelated ticket message must NOT enter liveFeed
  latestStreamHandlers.message({
    message: { id: 'm-other', item_id: 'FEAT-096', session_id: 'unrelated-impl', sender_name: 'agy', content: 'Implementer note' },
  });
  assert.equal(appState.qa.liveFeedByProject.handoff.length, 1);

  // Incoming live stage-qa message on FEAT-096 MUST enter liveFeed
  latestStreamHandlers.message({
    message: { id: 'm-stage-1', item_id: 'FEAT-096', session_id: 's-stage-qa', sender_name: 'qa-verifier', content: 'Running qa_http_probe' },
  });
  assert.equal(appState.qa.liveFeedByProject.handoff.length, 2);
  assert.ok(appState.qa.liveFeedByProject.handoff[1].text.includes('Running qa_http_probe'));

  // W3C APG focus preserved across background SSE re-render when a treeitem has focus
  focusedIds = [];
  controller.render();
  assert.deepEqual(focusedIds, ['auth']);

  // Enter key on focused treeitem preserves focus after re-render
  focusedIds = [];
  const keydownHandler = listeners.get('keydown');
  assert.equal(typeof keydownHandler, 'function');
  keydownHandler({
    key: 'Enter',
    preventDefault: () => {},
    target: {
      closest: (sel) => (sel.includes('treeitem') ? treeItemEl : null),
    },
  });
  assert.deepEqual(focusedIds, ['auth']);

  // handleQaUpdated performs a single overview+project fetch without flipping loading=true
  overviewCalls = 0;
  projectQaCalls = 0;
  let loadingFlipped = false;
  let origLoading = appState.qa.loading;
  Object.defineProperty(appState.qa, 'loading', {
    get: () => origLoading,
    set: (v) => {
      if (v) loadingFlipped = true;
      origLoading = v;
    },
    configurable: true,
  });
  controller.handleQaUpdated({ projectSlug: 'handoff', reason: 'comment_created' });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(overviewCalls, 1, 'qa_updated must not trigger duplicate getQaOverview() calls');
  assert.equal(projectQaCalls, 1);
  assert.equal(loadingFlipped, false, 'silent SSE refresh must not flash loading=true when cached');
});

test('FEAT-103 honest verification % vs completeness % (untested=0%, executedBehaviors, legacy executedJourneys)', () => {
  assert.equal(QA_SURFACE_FILTERS.length, 7);

  // Untested tree with 100% assertions and 0 not_testable MUST still report 0% verified (NOT 100%)
  const pureAssertionsTree = {
    schemaVersion: 2,
    completeness: { completenessPct: 15, blindSpotCount: 24 },
    modules: [
      {
        id: 'api',
        nodeId: 'api',
        name: 'API',
        domain: 'backend-api',
        surface: 'api',
        features: [
          {
            id: 'health',
            nodeId: 'api/health',
            name: 'Health',
            behaviors: [
              { id: 'ok', nodeId: 'api/health/ok', title: 'GET /api/health returns 200', kind: 'assertion' },
              { id: 'csp', nodeId: 'api/health/csp', title: 'CSP header set', kind: 'assertion' },
            ],
          },
        ],
      },
    ],
  };

  const untestedRollup = computeProjectQaRollup({
    project: { slug: 'demo', name: 'Demo' },
    onboardingStatus: 'ready',
    state: { tree_snapshot: pureAssertionsTree },
    latestRun: null,
  });
  assert.equal(untestedRollup.completenessPct, 15);
  assert.equal(untestedRollup.verifiedPct, 0);
  assert.equal(untestedRollup.verificationSource, 'untested');

  // A run without executedBehaviors or executedJourneys (only manifest preview counts) must remain 0%
  const toollessRunRollup = computeProjectQaRollup({
    project: { slug: 'demo', name: 'Demo' },
    onboardingStatus: 'ready',
    state: { tree_snapshot: pureAssertionsTree },
    latestRun: {
      id: 'run-toolless',
      verdict: 'PASS',
      coverage_summary: { testedCount: 10, notTestableCount: 0 },
      coverage_matrix: { tested: [{ id: 'runtime-node-http', source: 'manifest' }] },
    },
  });
  assert.equal(toollessRunRollup.verifiedPct, 0);
  assert.equal(toollessRunRollup.verificationSource, 'untested');

  // Legacy run fallback using coverage_matrix.executedJourneys
  const legacyRollup = computeProjectQaRollup({
    project: { slug: 'demo', name: 'Demo' },
    onboardingStatus: 'ready',
    state: { tree_snapshot: makeSampleTreeSnapshot() },
    latestRun: {
      id: 'run-legacy',
      verdict: 'PASS',
      coverage_matrix: {
        executedJourneys: [{ name: 'Authentication: Password Login' }],
      },
    },
  });
  assert.equal(legacyRollup.verificationSource, 'legacy_journeys');
  assert.equal(legacyRollup.verifiedCount, 1);
  assert.equal(legacyRollup.verifiedPct, 50);

  // Newest executedBehaviors across multiple runs takes precedence per nodeId
  const multiRunRollup = computeProjectQaRollup({
    project: { slug: 'demo', name: 'Demo' },
    onboardingStatus: 'ready',
    state: { tree_snapshot: pureAssertionsTree },
    runs: [
      {
        id: 'run-new',
        coverage_matrix: {
          executedBehaviors: [{ nodeId: 'api/health/ok', status: 'fail', tool: 'qa_http_probe' }],
        },
      },
      {
        id: 'run-old',
        coverage_matrix: {
          executedBehaviors: [
            { nodeId: 'api/health/ok', status: 'pass', tool: 'qa_http_probe' },
            { nodeId: 'api/health/csp', status: 'pass', tool: 'qa_http_probe' },
          ],
        },
      },
    ],
  });
  assert.equal(multiRunRollup.verificationSource, 'executed_behaviors');
  assert.equal(multiRunRollup.verifiedCount, 1);
  assert.equal(multiRunRollup.verifiedPct, 50);
});

test('FEAT-103 Blind-Spots Drawer, Dual Outline/Visual Map, Surface Filters, Rich Inspector & XSS safety', () => {
  const xss = '<img src=x onerror="alert(1)"><script>pwn()</script>';
  const richTreeSnapshot = {
    schemaVersion: 2,
    completeness: {
      completenessPct: 58,
      blindSpotCount: 5,
      totals: {
        uncoveredUiSurfaces: 1,
        uncoveredRoutes: 1,
        uncoveredCliAndMcp: 1,
        shallowCatchAllModules: 1,
        unmappedFiles: 1,
      },
      uncoveredUiSurfaces: [{ id: 'view-qa', kind: 'view', file: 'public/index.html', label: `QA View ${xss}` }],
      uncoveredRoutes: [{ method: 'POST', path: `/api/secret/${xss}`, file: 'src/routes/secret.js' }],
      uncoveredCliAndMcp: [{ kind: 'mcp', name: `qa_probe_${xss}`, file: '' }],
      shallowCatchAllModules: [
        {
          moduleId: 'board',
          name: `Board ${xss}`,
          resolvedFileCount: 12,
          behaviorCount: 2,
          behaviorsPerFile: 0.17,
          uncoveredDirectories: ['public/js/modules'],
          reasons: ['low_behavior_density', 'uncovered_directory_codepaths'],
        },
      ],
      unmappedFiles: ['src/core/orphan.js'],
    },
    danglingTestRefs: [
      { nodeId: 'auth/login/valid-login', moduleId: 'auth', featureId: 'login', testRef: `test/missing-${xss}.js`, reason: 'missing' },
    ],
    modules: [
      {
        id: 'auth',
        nodeId: 'auth',
        name: 'Auth API',
        domain: 'backend-api',
        surface: 'api',
        risk: 'high',
        codePaths: ['src/routes/auth.js'],
        routes: ['/api/auth/login'],
        features: [
          {
            id: 'login',
            nodeId: 'auth/login',
            name: 'Password Login',
            surface: 'api',
            route: '/api/auth/login',
            steps: ['POST /api/auth/login', 'Verify HttpOnly cookie'],
            expected: 'Returns 200 with session cookie',
            testRefs: ['test/v2-security-foundation.test.js'],
            behaviors: [
              {
                id: 'valid-login',
                nodeId: 'auth/login/valid-login',
                title: 'Valid credentials return session cookie',
                kind: 'assertion',
                surface: 'api',
                steps: ['Send valid credentials', 'Inspect Set-Cookie header'],
                expected: 'HttpOnly cookie issued',
                testRefs: ['test/v2-security-foundation.test.js'],
              },
              {
                id: 'bad-login',
                nodeId: 'auth/login/bad-login',
                title: 'Invalid password returns 401',
                kind: 'assertion',
                surface: 'api',
              },
            ],
          },
        ],
      },
      {
        id: 'board',
        nodeId: 'board',
        name: 'Board UI',
        domain: 'frontend-ui',
        surface: 'ui',
        risk: 'medium',
        codePaths: ['public/js/app.js'],
        routes: ['/'],
        features: [
          {
            id: 'cards',
            nodeId: 'board/cards',
            name: 'Kanban Cards',
            surface: 'ui',
            route: '/',
            behaviors: [
              {
                id: 'render-cards',
                nodeId: 'board/cards/render-cards',
                title: 'Cards render cleanly',
                kind: 'assertion',
                surface: 'ui',
              },
            ],
          },
        ],
      },
    ],
  };

  const runs = [
    {
      id: 'run-1',
      verdict: 'FAIL',
      coverage_matrix: {
        executedBehaviors: [
          { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
          { nodeId: 'auth/login/bad-login', status: 'fail', tool: 'qa_http_probe' },
        ],
      },
    },
  ];

  // Surface filter isolates only UI modules
  const uiOnlyVm = buildFunctionalityTreeViewModel({
    treeSnapshot: richTreeSnapshot,
    runs,
    surface: 'ui',
  });
  assert.deepEqual(
    uiOnlyVm.modules.map((m) => m.id),
    ['board']
  );
  assert.equal(uiOnlyVm.domainGroups.length, 1);
  assert.equal(uiOnlyVm.domainGroups[0].domain, 'frontend-ui');

  // Outline view renders domain headers, honest dual metrics, blind-spots drawer, L1 Deepen, L2 Hunt Feature, and rich inspector
  const outlineHtml = renderProjectQaWorkbenchHtml({
    projectQa: {
      project: { slug: 'handoff', name: 'Handoff' },
      onboardingStatus: 'ready',
      qaPluginsEnabled: true,
      state: {
        manifest_present: true,
        manifest_valid: true,
        schema_version: 2,
        tree_snapshot: richTreeSnapshot,
      },
      runs,
      findings: [],
      comments: [],
    },
    uiState: {
      viewMode: 'outline',
      surfaceFilter: 'all',
      blindSpotsOpen: true,
      selectedNodeId: 'auth/login/valid-login',
      expandedIds: new Set(['auth', 'auth/login', 'board', 'board/cards']),
      activeTab: 'tree',
    },
  });

  assert.ok(outlineHtml.includes('Tree Completeness 58%'));
  assert.ok(outlineHtml.includes('QA Verified 33%'));
  assert.ok(outlineHtml.includes('Behavioral Blind Spots (5)'));
  assert.ok(outlineHtml.includes('Cover Blind Spots (PR)'));
  assert.ok(outlineHtml.includes('Shallow / Catch-All Modules (1)'));
  assert.ok(outlineHtml.includes('Uncovered UI Surfaces (1)'));
  assert.ok(outlineHtml.includes('Uncovered HTTP Routes (1)'));
  assert.ok(outlineHtml.includes('Uncovered CLI &amp; MCP Surfaces (1)'));
  assert.ok(outlineHtml.includes('Unmapped Source Files (1)'));
  assert.ok(outlineHtml.includes('data-qa-cover-module="board"'));
  assert.ok(outlineHtml.includes('data-qa-cover-path="public/index.html"'));
  assert.ok(outlineHtml.includes('data-qa-prefill-comment='));
  assert.ok(outlineHtml.includes('data-qa-domain-header="frontend-ui"'));
  assert.ok(outlineHtml.includes('data-qa-domain-header="backend-api"'));
  assert.ok(outlineHtml.includes('data-qa-expand-all="true"'));
  assert.ok(outlineHtml.includes('data-qa-collapse-all="true"'));
  assert.ok(outlineHtml.includes('data-qa-surface-filter="ui"'));
  assert.ok(outlineHtml.includes('data-qa-hunt-feature="auth/login"'));
  assert.ok(outlineHtml.includes('data-qa-deepen-module="auth"'));
  assert.ok(outlineHtml.includes('✓ Verified'));
  assert.ok(outlineHtml.includes('✗ Failing'));
  assert.ok(outlineHtml.includes('○ Untested'));
  assert.ok(outlineHtml.includes('🧪 Unit'));
  assert.ok(outlineHtml.includes('Behavioral Steps'));
  assert.ok(outlineHtml.includes('Expected Outcome'));
  assert.ok(outlineHtml.includes('HttpOnly cookie issued'));
  assert.ok(outlineHtml.includes('Unit / Integration Test Refs (1)'));
  assert.ok(outlineHtml.includes('Dangling Test Refs (1)'));
  assert.equal(outlineHtml.includes('<script>pwn()</script>'), false);
  assert.equal(outlineHtml.includes('<img src=x'), false);
  const outlineAttrsStripped = outlineHtml.replace(/"[^"]*"/g, '""');
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(outlineAttrsStripped), false, 'Rendered HTML must have zero inline on* handlers');

  // Visual Map view switches cleanly and exposes clickable Domain -> Module -> Feature cards
  const vmapHtml = renderProjectQaWorkbenchHtml({
    projectQa: {
      project: { slug: 'handoff', name: 'Handoff' },
      onboardingStatus: 'ready',
      qaPluginsEnabled: true,
      state: {
        manifest_present: true,
        manifest_valid: true,
        schema_version: 2,
        tree_snapshot: richTreeSnapshot,
      },
      runs,
      findings: [],
      comments: [],
    },
    uiState: {
      viewMode: 'visual-map',
      selectedNodeId: 'board',
      activeTab: 'tree',
    },
  });
  assert.ok(vmapHtml.includes('data-qa-visual-map="true"'));
  assert.ok(vmapHtml.includes('data-qa-vmap-module="board"'));
  assert.ok(vmapHtml.includes('data-qa-select-node="board/cards"'));
  assert.ok(vmapHtml.includes('Shallow / Catch-All Module Warning'));
  assert.equal(vmapHtml.includes('<script>pwn()</script>'), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(vmapHtml), false);

  // Direct module helper check: zero blind spots returns empty string
  assert.equal(renderBlindSpotsDrawerHtml({ completeness: { completenessPct: 100, blindSpotCount: 0 } }), '');
  assert.equal(renderVisualHierarchyMapHtml({ domainGroups: [] }), '');

  const visualsSrc = fs.readFileSync(path.resolve('public/js/modules/qa-tree-visuals.js'), 'utf8');
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(visualsSrc), false, 'qa-tree-visuals.js must have zero inline on* handlers');
});

test('FEAT-103 controller wires L2 Hunt Feature, L1 Deepen Module, Cover Blind Spots, Expand/Collapse All, View Mode & Surface Filters', async () => {
  const bugHuntCalls = [];
  const applyTreeCalls = [];
  const listeners = new Map();
  const commentInput = { value: '', focus: () => {} };

  const mockContainer = {
    innerHTML: '',
    ownerDocument: { activeElement: null },
    contains: () => false,
    querySelector: (sel) => (sel === '.qa-comment-input' ? commentInput : null),
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => listeners.set(ev, fn),
  };

  const appState = {
    view: 'qa',
    project: 'handoff',
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    config: { features: { qaPlugins: true } },
    runners: { onlineRunners: 1, active: [] },
    qa: createQaWorkbenchState(),
  };

  const projectQaPayload = {
    project: { slug: 'handoff', name: 'Handoff' },
    qaPluginsEnabled: true,
    onboardingStatus: 'ready',
    state: {
      manifest_present: true,
      manifest_valid: true,
      schema_version: 2,
      tree_snapshot: {
        ...makeSampleTreeSnapshot(),
        completeness: {
          completenessPct: 60,
          blindSpotCount: 3,
          unmappedFiles: ['src/core/foo.js', '/etc/passwd', '../escape.js'],
          uncoveredUiSurfaces: [{ id: 'view-qa', kind: 'view', file: 'public/index.html', label: 'QA' }],
          shallowCatchAllModules: [{ moduleId: 'board', name: 'Board', resolvedFileCount: 10, behaviorCount: 2 }],
        },
      },
    },
    staleness: { summary: { total: 2, stale: 0, fresh: 2 }, modulesById: {} },
    runs: [],
    findings: [],
    comments: [],
  };

  const controller = createQaWorkbenchController({
    api: {
      getQaOverview: async () => ({ ok: true, qaPluginsEnabled: true, projects: [] }),
      getProjectQa: async () => projectQaPayload,
      triggerQaBugHunt: async (slug, data) => {
        bugHuntCalls.push({ slug, data });
        return { ok: true, session: { id: 'sess-hunt' } };
      },
      applyQaTree: async (slug, data) => {
        applyTreeCalls.push({ slug, data });
        return { ok: true, item: { id: 'FEAT-999' } };
      },
    },
    connectMultiItemStream: () => ({ close: () => {}, isClosed: () => false, reconnect: () => {} }),
    getState: () => appState,
    getContainer: () => mockContainer,
  });

  await controller.refreshView({ slug: 'handoff' });
  const dispatchClick = (dataset, attrSelector) => {
    const fn = listeners.get('click');
    const el = { dataset };
    fn({
      stopPropagation: () => {},
      target: {
        closest: (sel) => (sel === attrSelector ? el : null),
      },
    });
  };

  // Toggle view mode & surface filter & blind spots
  dispatchClick({ qaViewMode: 'visual-map' }, '[data-qa-view-mode]');
  assert.equal(appState.qa.viewMode, 'visual-map');
  dispatchClick({ qaSurfaceFilter: 'ui' }, '[data-qa-surface-filter]');
  assert.equal(appState.qa.surfaceFilter, 'ui');
  dispatchClick({}, '[data-qa-toggle-blind-spots]');
  assert.equal(appState.qa.blindSpotsOpen, true);

  // Expand All & Collapse All
  dispatchClick({}, '[data-qa-expand-all]');
  assert.ok(appState.qa.expandedIds.has('auth'));
  assert.ok(appState.qa.expandedIds.has('auth/login'));
  assert.ok(appState.qa.expandedIds.has('board/cards'));
  dispatchClick({}, '[data-qa-collapse-all]');
  assert.equal(appState.qa.expandedIds.size, 0);

  // L2 Hunt Feature dispatches scopeNodeIds
  dispatchClick({ qaHuntFeature: 'auth/login' }, '[data-qa-hunt-feature]');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bugHuntCalls.length, 1);
  assert.deepEqual(bugHuntCalls[0], {
    slug: 'handoff',
    data: { scopeNodeIds: ['auth/login'], lenses: [] },
  });

  // L1 Deepen Module dispatches mode: 'deepen_module'
  dispatchClick({ qaDeepenModule: 'auth' }, '[data-qa-deepen-module]');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(applyTreeCalls.length, 1);
  assert.deepEqual(applyTreeCalls[0], {
    slug: 'handoff',
    data: { mode: 'deepen_module', moduleId: 'auth' },
  });

  // Cover Blind Spots (PR) filters out unsafe paths and dispatches valid deepen_module payload
  dispatchClick({ qaProject: 'handoff' }, '[data-qa-cover-blind-spots]');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(applyTreeCalls.length, 2);
  assert.equal(applyTreeCalls[1].data.mode, 'deepen_module');
  assert.equal(applyTreeCalls[1].data.moduleId, 'board');
  assert.deepEqual(applyTreeCalls[1].data.unmappedPaths, ['src/core/foo.js', 'public/index.html']);

  // Prefill comment fallback switches to tree tab and populates inspector textarea
  dispatchClick({ qaPrefillComment: 'Add MCP tool coverage' }, '[data-qa-prefill-comment]');
  assert.equal(appState.qa.activeTab, 'tree');
  assert.equal(commentInput.value, 'Add MCP tool coverage');
});

test('FEAT-103 review fix: W3C APG keyboard order matches domain-grouped Outline DOM order, no duplicate title attrs, and >300-char path guard', () => {
  // Raw manifest places cli-mcp first, backend-api second, frontend-ui third
  const outOfOrderTree = {
    schemaVersion: 2,
    modules: [
      {
        id: 'cli-mod',
        nodeId: 'cli-mod',
        name: 'CLI Module',
        domain: 'cli-mcp',
        surface: 'cli',
        features: [
          {
            id: 'cmd',
            nodeId: 'cli-mod/cmd',
            name: 'CLI Command',
            behaviors: [{ id: 'b1', nodeId: 'cli-mod/cmd/b1', title: 'Runs', kind: 'assertion' }],
          },
        ],
      },
      {
        id: 'api-mod',
        nodeId: 'api-mod',
        name: 'API Module',
        domain: 'backend-api',
        surface: 'api',
        features: [
          {
            id: 'ep',
            nodeId: 'api-mod/ep',
            name: 'API Endpoint',
            behaviors: [{ id: 'b2', nodeId: 'api-mod/ep/b2', title: 'Returns 200', kind: 'assertion' }],
          },
        ],
      },
      {
        id: 'ui-mod',
        nodeId: 'ui-mod',
        name: 'UI Module',
        domain: 'frontend-ui',
        surface: 'ui',
        features: [
          {
            id: 'view',
            nodeId: 'ui-mod/view',
            name: 'UI View',
            behaviors: [{ id: 'b3', nodeId: 'ui-mod/view/b3', title: 'Renders', kind: 'assertion' }],
          },
        ],
      },
    ],
  };

  const vm = buildFunctionalityTreeViewModel({ treeSnapshot: outOfOrderTree });
  // Visual domain order: frontend-ui -> backend-api -> cli-mcp
  assert.deepEqual(
    vm.domainGroups.map((g) => g.domain),
    ['frontend-ui', 'backend-api', 'cli-mcp']
  );
  assert.deepEqual(
    vm.modules.map((m) => m.id),
    ['ui-mod', 'api-mod', 'cli-mod']
  );

  const visibleCollapsed = flattenVisibleTreeNodes(vm.modules, new Set());
  assert.deepEqual(
    visibleCollapsed.map((n) => n.nodeId),
    ['ui-mod', 'api-mod', 'cli-mod']
  );

  // ArrowDown from top visual node moves to api-mod; ArrowUp from cli-mod moves to api-mod
  assert.equal(resolveTreeKeyAction(visibleCollapsed, 'ui-mod', 'ArrowDown').focusNodeId, 'api-mod');
  assert.equal(resolveTreeKeyAction(visibleCollapsed, 'api-mod', 'ArrowDown').focusNodeId, 'cli-mod');
  assert.equal(resolveTreeKeyAction(visibleCollapsed, 'cli-mod', 'ArrowUp').focusNodeId, 'api-mod');
  assert.equal(resolveTreeKeyAction(visibleCollapsed, 'api-mod', 'ArrowUp').focusNodeId, 'ui-mod');
  assert.equal(resolveTreeKeyAction(visibleCollapsed, 'cli-mod', 'Home').focusNodeId, 'ui-mod');
  assert.equal(resolveTreeKeyAction(visibleCollapsed, 'ui-mod', 'End').focusNodeId, 'cli-mod');

  // Rendered Outline DOM order and fallback selection (no selectedNodeId) match visual order,
  // and disabled Hunt buttons emit a single title attribute
  const html = renderProjectQaWorkbenchHtml({
    projectQa: {
      project: { slug: 'demo', name: 'Demo' },
      onboardingStatus: 'ready',
      qaPluginsEnabled: false,
      state: {
        manifest_present: true,
        manifest_valid: true,
        schema_version: 2,
        tree_snapshot: outOfOrderTree,
      },
      runs: [],
      findings: [],
      comments: [],
    },
    uiState: {
      viewMode: 'outline',
      expandedIds: new Set(['ui-mod']),
      activeTab: 'tree',
    },
    qaPluginsEnabled: false,
  });

  const uiIdx = html.indexOf('data-qa-node-id="ui-mod"');
  const apiIdx = html.indexOf('data-qa-node-id="api-mod"');
  const cliIdx = html.indexOf('data-qa-node-id="cli-mod"');
  assert.ok(uiIdx > -1 && apiIdx > uiIdx && cliIdx > apiIdx, 'DOM order must match domainGroups order');
  // Fallback selection chooses visual first node (ui-mod)
  assert.ok(html.includes('data-qa-node-id="ui-mod"\n      aria-level="1"\n      aria-selected="true"'));
  // Zero duplicate title= attributes on any single HTML tag
  const tagsWithDupTitle = html.match(/<[^>]*\btitle="[^"]*"[^>]*\btitle="[^"]*"[^>]*>/g);
  assert.equal(tagsWithDupTitle, null, 'HTML elements must never contain duplicate title attributes');

  const vmapDisabledHtml = renderVisualHierarchyMapHtml({
    domainGroups: vm.domainGroups,
    selectedNodeId: 'ui-mod',
    qaPluginsEnabled: false,
  });
  assert.equal(
    vmapDisabledHtml.match(/<[^>]*\btitle="[^"]*"[^>]*\btitle="[^"]*"[^>]*>/g),
    null,
    'Visual map buttons must never contain duplicate title attributes'
  );

  // Blind-spots >300-char path falls back to prefilled comment instead of invalid deepen_module path
  const overlongPath = `src/${'a'.repeat(305)}.js`;
  const drawerHtml = renderBlindSpotsDrawerHtml({
    completeness: {
      completenessPct: 80,
      blindSpotCount: 1,
      unmappedFiles: [overlongPath],
    },
    open: true,
    projectSlug: 'demo',
  });
  assert.equal(drawerHtml.includes('data-qa-cover-path='), false);
  assert.ok(drawerHtml.includes('data-qa-prefill-comment='));
});


test('FEAT-108 qa-findings-ui: master-detail segments, structured Bug Report, legacy fallback, inline Ticket Generator & XSS safety', () => {
  assert.deepEqual(
    QA_FINDING_SEGMENTS.map((s) => s.id),
    ['open', 'ticketed', 'triaged']
  );

  const xss = '<img src=x onerror="alert(1)"><script>steal()</script>';
  const findings = [
    {
      id: 'f-open-ux',
      tier: 'inconvenience',
      status: 'open',
      run_id: 'run-1',
      last_seen_run_id: 'run-2',
      occurrence_count: 1,
      title: 'Minor tooltip overlap',
      tool: 'qa_browser_snapshot',
      route: '/board',
      evidence: 'Tooltip overlaps border',
      repro: 'Hover card badge',
    },
    {
      id: 'f-open-blocker',
      tier: 'blocker',
      status: 'open',
      run_id: 'run-1',
      last_seen_run_id: 'run-2',
      occurrence_count: 3,
      module_id: 'auth',
      feature_id: 'login',
      node_id: 'auth/login/valid-login',
      surface: 'api',
      suggested_priority: 'critical',
      title: `Login returns 500 ${xss}`,
      summary: `POST /api/auth/login crashes on valid body ${xss}`,
      expected: 'Returns 200 with HttpOnly session cookie',
      actual: 'Returns 500 Internal Server Error',
      impact: 'Operators cannot sign in',
      repro: '1. POST /api/auth/login\n2. Observe 500',
      evidence: 'status=500 body={"error":"boom"}',
      tool: 'qa_http_probe',
      route: '/api/auth/login',
    },
    {
      id: 'f-ticketed',
      tier: 'blocker',
      status: 'ticket_created',
      linked_item_id: 'BUG-042',
      triage_note: 'Confirmed on staging',
      run_id: 'run-1',
      title: 'SSE drops after 30s',
      tool: 'qa_sse_probe',
      route: '/api/events',
    },
    {
      id: 'f-triaged',
      tier: 'inconvenience',
      status: 'intended_behavior',
      run_id: 'run-2',
      title: 'Rate limit returns 429',
    },
  ];

  assert.equal(classifyFindingSegment(findings[0]), 'open');
  assert.equal(classifyFindingSegment(findings[2]), 'ticketed');
  assert.equal(classifyFindingSegment(findings[3]), 'triaged');

  // Open findings sort blockers ahead of UX inconveniences
  const openList = filterQaFindings(findings, { segment: 'open' });
  assert.deepEqual(
    openList.map((f) => f.id),
    ['f-open-blocker', 'f-open-ux']
  );

  // Run filter matches run_id OR last_seen_run_id
  const run2Open = filterQaFindings(findings, { segment: 'open', runId: 'run-2' });
  assert.equal(run2Open.length, 2);
  const run2Ticketed = filterQaFindings(findings, { segment: 'ticketed', runId: 'run-2' });
  assert.equal(run2Ticketed.length, 0);

  // Default draft honors suggested_priority and tier labels
  const draft = computeDefaultTicketDraft(findings[1]);
  assert.equal(draft.priority, 'critical');
  assert.equal(draft.labels, 'qa, bug-hunt');
  assert.equal(draft.dispatchNow, false);
  assert.equal(draft.dispatchAction, 'orchestrate');

  const uxDraft = computeDefaultTicketDraft(findings[0]);
  assert.equal(uxDraft.priority, 'low');
  assert.equal(uxDraft.labels, 'qa, ux-friction');

  // Structured Bug Report + Ticket Generator with opt-in dispatchNow=true
  const openHtml = renderFindingsMasterDetailHtml({
    findings,
    selectedFindingId: 'f-open-blocker',
    segment: 'open',
    runFilterId: 'run-2',
    draft: { ...draft, dispatchNow: true, dispatchAction: 'plan', note: 'Urgent fix' },
    qaPluginsEnabled: false,
    projectSlug: 'handoff',
  });
  assert.ok(openHtml.includes('×3'));
  assert.ok(openHtml.includes('Bug Explanation &amp; Impact'));
  assert.ok(openHtml.includes('Operators cannot sign in'));
  assert.ok(openHtml.includes('Expected vs. Actual'));
  assert.ok(openHtml.includes('Returns 200 with HttpOnly session cookie'));
  assert.ok(openHtml.includes('Returns 500 Internal Server Error'));
  assert.ok(openHtml.includes('Reproduction Steps'));
  assert.ok(openHtml.includes('Verified Tool Evidence'));
  assert.ok(openHtml.includes('Jump to Tree'));
  assert.ok(openHtml.includes('data-qa-clear-run-filter="true"'));
  assert.ok(openHtml.includes('Create &amp; Dispatch Bug Ticket'));
  assert.ok(openHtml.includes('disabled title="QA plugins disabled"'));
  assert.equal(openHtml.includes('<script>steal()</script>'), false);
  assert.equal(openHtml.includes('<img src=x'), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(openHtml.replace(/"[^"]*"/g, '""')), false);

  // Legacy finding without structured fields renders graceful fallbacks
  const legacyHtml = renderFindingsMasterDetailHtml({
    findings,
    selectedFindingId: 'f-open-ux',
    segment: 'open',
    qaPluginsEnabled: true,
    projectSlug: 'handoff',
  });
  assert.ok(legacyHtml.includes('Non-blocking UX or usability friction.'));
  assert.ok(legacyHtml.includes('Behavior matches the declared contract'));
  assert.ok(legacyHtml.includes('Create Bug Ticket'));

  // Ticketed finding shows linked BUG-042 card instead of duplicate ticket form
  const ticketedHtml = renderFindingsMasterDetailHtml({
    findings,
    selectedFindingId: 'f-ticketed',
    segment: 'ticketed',
    qaPluginsEnabled: true,
    projectSlug: 'handoff',
  });
  assert.ok(ticketedHtml.includes('Ticket Created'));
  assert.ok(ticketedHtml.includes('data-qa-open-item="BUG-042"'));
  assert.ok(ticketedHtml.includes('Confirmed on staging'));
  assert.equal(ticketedHtml.includes('data-qa-ticket-form="true"'), false);
});

test('FEAT-108 qa-agent-pane: message deduplication, dedicated QA-<SLUG> channel, collapsible scope, run drilldown & XSS safety', () => {
  const xss = '<img src=x onerror="alert(1)"><script>x()</script>';
  const merged = mergeQaAgentMessages(
    [
      { id: 'm1', sender_name: 'qa-agent', kind: 'text', content: 'Persisted start', created_at: '2027-01-01T00:00:00Z' },
      { id: 'm2', sender_name: 'qa-agent', kind: 'text', content: 'Persisted probe', created_at: '2027-01-01T00:01:00Z' },
    ],
    [
      { id: 'm2', sender: 'qa-agent', kind: 'text', text: 'Duplicate SSE probe', at: '2027-01-01T00:01:00Z' },
      { id: 'm3', sender: 'qa-agent', kind: 'status', text: 'Live finish', at: '2027-01-01T00:02:00Z' },
    ]
  );
  assert.deepEqual(
    merged.map((m) => m.id),
    ['m1', 'm2', 'm3']
  );

  const html = renderQaAgentPaneHtml({
    qaAgentItemId: 'QA-HANDOFF',
    qaMessages: [{ id: 'm1', sender_name: 'qa-agent', content: `Probing /api/health ${xss}` }],
    liveFeed: [{ id: 'm1', sender: 'qa-agent', text: 'Duplicate' }],
    runs: [
      {
        id: 'run-42',
        mode: 'bug_hunt',
        verdict: 'FAIL',
        branch: 'feat/test',
        item_id: 'QA-HANDOFF',
        scope_module_ids: ['auth'],
        summary: `Found login blocker ${xss}`,
      },
    ],
    findings: [
      { id: 'f1', run_id: 'run-42', status: 'open', tier: 'blocker', title: 'Login 500' },
      { id: 'f2', last_seen_run_id: 'run-42', status: 'open', tier: 'inconvenience', title: 'Toast clip' },
    ],
    allModules: [{ id: 'auth', name: 'Authentication' }],
    selectedModules: ['auth'],
    selectedLenses: ['api-auth-sse-fuzzer'],
    lenses: QA_WORKBENCH_LENSES,
    scopeOpen: true,
    isLiveRunning: true,
    qaPluginsEnabled: true,
    projectSlug: 'handoff',
  });

  assert.ok(html.includes('data-qa-agent-channel="QA-HANDOFF"'));
  assert.ok(html.includes('qa-status-pill is-running'));
  assert.ok(html.includes('Scope (2)'));
  assert.ok(html.includes('data-qa-agent-scope-drawer="true"'));
  assert.ok(html.includes('Live QA-HANDOFF Stream (1)'));
  assert.ok(html.includes('data-qa-filter-run-findings="run-42"'));
  assert.ok(html.includes('2 findings'));
  assert.equal(html.includes('data-qa-open-item="QA-HANDOFF"'), false, 'Run cards should not link back to QA-<SLUG> drawer');
  assert.equal(html.includes('<script>x()</script>'), false);
  assert.equal(html.includes('<img src=x'), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(html), false);
});

test('FEAT-108 progressive disclosure: single-row header, 3 top-level sub-tabs, filter popover + active chips & collapsible tech metadata', () => {
  const html = renderProjectQaWorkbenchHtml({
    projectQa: {
      project: { slug: 'handoff', name: 'Handoff' },
      onboardingStatus: 'ready',
      qaAgentItemId: 'QA-HANDOFF',
      qaPluginsEnabled: true,
      state: {
        manifest_present: true,
        manifest_valid: true,
        schema_version: 2,
        tree_snapshot: {
          ...makeSampleTreeSnapshot(),
          completeness: { completenessPct: 80, blindSpotCount: 2, unmappedFiles: ['src/a.js', 'src/b.js'] },
        },
      },
      staleness: { summary: { total: 2, stale: 0, fresh: 2 }, modulesById: {} },
      runs: [],
      findings: [{ id: 'f-1', tier: 'blocker', status: 'open', title: 'Crash on submit' }],
      comments: [{ id: 'c-1', node_id: 'auth', status: 'open', comment: 'Add edge case' }],
    },
    uiState: {
      activeTab: 'tree',
      filter: 'failing',
      surfaceFilter: 'api',
      blindSpotsOpen: false,
      selectedNodeId: 'auth',
      expandedIds: new Set(['auth']),
    },
    runners: {
      onlineRunners: 1,
      active: [{ id: 's-qa', project: 'handoff', status: 'running', metadata: { qa_mode: 'bug-hunt' } }],
    },
  });

  // Single-row header elements
  assert.ok(html.includes('data-qa-project-header="true"'));
  assert.ok(html.includes('QA-HANDOFF'));
  assert.ok(html.includes('Running'));
  assert.ok(html.includes('Open Findings (1)'));
  assert.ok(html.includes('Blind Spots (2)'));
  assert.ok(html.includes('Apply 1 Comment'));
  assert.ok(html.includes('Refresh Tree'));
  assert.ok(html.includes('Run Bug Hunt'));
  // Blind-spots drawer stays collapsed until toggled open
  assert.equal(html.includes('data-qa-blind-spots-drawer="true"'), false);

  // 3 top-level sub-tabs
  assert.ok(html.includes('data-qa-main-tab="findings"'));
  assert.ok(html.includes('data-qa-main-tab="tree"'));
  assert.ok(html.includes('data-qa-main-tab="agent"'));

  // Compact filter popover + active removable chips
  assert.ok(html.includes('data-qa-filter-popover="true"'));
  assert.ok(html.includes('data-qa-active-filters="true"'));
  assert.ok(html.includes('data-qa-clear-filter="true"'));
  assert.ok(html.includes('data-qa-clear-surface="true"'));

  // Technical metadata is collapsed by default when there are no dangling warnings
  assert.ok(html.includes('<details class="qa-tech-details" data-qa-tech-details="true">'));
});

test('FEAT-108 controller: defaults to Findings when open findings > 0, submits inline Ticket Generator, filters by run & clears filter chips', async () => {
  const triageCalls = [];
  let dataChangedCalls = 0;
  let runnersChangedCalls = 0;
  const listeners = new Map();
  const mockContainer = {
    innerHTML: '',
    ownerDocument: { activeElement: null },
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (ev, fn) => listeners.set(ev, fn),
  };

  const appState = {
    view: 'qa',
    project: 'handoff',
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    config: { features: { qaPlugins: true } },
    runners: { onlineRunners: 1, active: [] },
    qa: createQaWorkbenchState(),
  };

  const findings = [
    {
      id: 'f-1',
      tier: 'blocker',
      status: 'open',
      run_id: 'run-9',
      module_id: 'auth',
      feature_id: 'login',
      node_id: 'auth/login/valid-login',
      title: 'Auth 500 error',
      suggested_priority: 'high',
    },
  ];

  const controller = createQaWorkbenchController({
    api: {
      getQaOverview: async () => ({ ok: true, qaPluginsEnabled: true, projects: [] }),
      getProjectQa: async () => ({
        project: { slug: 'handoff', name: 'Handoff' },
        qaPluginsEnabled: true,
        onboardingStatus: 'ready',
        qaAgentItemId: 'QA-HANDOFF',
        qaMessages: [],
        state: {
          manifest_present: true,
          manifest_valid: true,
          schema_version: 2,
          tree_snapshot: makeSampleTreeSnapshot(),
        },
        staleness: { summary: { total: 2, stale: 0, fresh: 2 }, modulesById: {} },
        runs: [{ id: 'run-9', mode: 'bug_hunt', verdict: 'FAIL' }],
        findings,
        comments: [],
      }),
      triageQaFinding: async (slug, findingId, data) => {
        triageCalls.push({ slug, findingId, data });
        return { ok: true, item: { id: 'BUG-108' }, finding: { ...findings[0], status: 'ticket_created', linked_item_id: 'BUG-108' } };
      },
    },
    connectMultiItemStream: () => ({ close: () => {}, isClosed: () => false, reconnect: () => {} }),
    getState: () => appState,
    getContainer: () => mockContainer,
    onDataChanged: async () => {
      dataChangedCalls += 1;
    },
    onRunnersChanged: async () => {
      runnersChangedCalls += 1;
    },
  });

  await controller.refreshView({ slug: 'handoff' });
  assert.equal(appState.qa.activeTab, 'findings', 'Open findings > 0 must default activeTab to findings');

  const dispatchClick = (dataset, attrSelector) => {
    const fn = listeners.get('click');
    const el = { dataset };
    fn({
      stopPropagation: () => {},
      target: { closest: (sel) => (sel === attrSelector ? el : null) },
    });
  };

  // Toggle QA Agent scope drawer & filter findings by run from Run History card
  dispatchClick({ qaMainTab: 'agent' }, '[data-qa-main-tab]');
  assert.equal(appState.qa.activeTab, 'agent');
  dispatchClick({}, '[data-qa-toggle-scope]');
  assert.equal(appState.qa.agentScopeOpen, true);
  dispatchClick({ qaFilterRunFindings: 'run-9' }, '[data-qa-filter-run-findings]');
  assert.equal(appState.qa.activeTab, 'findings');
  assert.equal(appState.qa.findingsRunFilter, 'run-9');
  assert.equal(appState.qa.findingsSegment, 'open');

  // Clear run filter chip
  dispatchClick({}, '[data-qa-clear-run-filter]');
  assert.equal(appState.qa.findingsRunFilter, '');

  // Inline Ticket Generator draft edit + submit with dispatchNow=true
  const changeFn = listeners.get('change');
  changeFn({
    target: {
      type: 'checkbox',
      checked: true,
      dataset: { qaTicketField: 'dispatchNow' },
      matches: (sel) => sel === '[data-qa-ticket-field]',
      closest: (sel) => (sel === '[data-qa-ticket-form]' ? { dataset: { qaFindingId: 'f-1' } } : null),
    },
  });
  assert.equal(appState.qa.ticketDraftsByFinding['f-1'].dispatchNow, true);

  // Submit ticket form with FormData-compatible mock
  const origFormData = globalThis.FormData;
  globalThis.FormData = class MockFormData {
    constructor(form) {
      this._map = form._values;
    }
    get(k) {
      return this._map[k] ?? null;
    }
  };
  try {
    const submitFn = listeners.get('submit');
    submitFn({
      preventDefault: () => {},
      target: {
        dataset: { qaFindingId: 'f-1' },
        _values: {
          title: 'Custom Login 500 Ticket',
          priority: 'critical',
          labels: 'qa, auth',
          note: 'Repro verified locally',
          dispatchAction: 'plan',
        },
        matches: (sel) => sel === '[data-qa-ticket-form]',
        querySelector: (sel) =>
          sel === '[name="dispatchNow"]'
            ? { checked: true }
            : sel === '[name="dispatchAction"]'
              ? { value: 'plan' }
              : null,
      },
    });
    await new Promise((r) => setTimeout(r, 15));
  } finally {
    globalThis.FormData = origFormData;
  }

  assert.equal(triageCalls.length, 1);
  assert.deepEqual(triageCalls[0], {
    slug: 'handoff',
    findingId: 'f-1',
    data: {
      action: 'create_ticket',
      title: 'Custom Login 500 Ticket',
      priority: 'critical',
      labels: 'qa, auth',
      note: 'Repro verified locally',
      dispatchNow: true,
      dispatchAction: 'plan',
    },
  });
  assert.equal(appState.qa.findingsSegment, 'ticketed');
  assert.equal(appState.qa.selectedFindingId, 'f-1');
  assert.equal(appState.qa.ticketDraftsByFinding['f-1'], undefined);
  assert.equal(dataChangedCalls, 1);
  assert.equal(runnersChangedCalls, 1);

  // Active tree filter chip clearing
  appState.qa.filter = 'stale';
  appState.qa.surfaceFilter = 'ui';
  dispatchClick({}, '[data-qa-clear-filter]');
  assert.equal(appState.qa.filter, 'all');
  dispatchClick({}, '[data-qa-clear-surface]');
  assert.equal(appState.qa.surfaceFilter, 'all');
});


test('FEAT-108 review fix: Tree Filter Popover anchors left with overflow visible on .qa-tree-pane (never clipped off-left or bottom)', () => {
  const stylesCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');

  // .qa-tree-pane must keep overflow: visible so the filter popover is not clipped on wrapped rows or short trees
  assert.match(stylesCss, /\.qa-tree-pane\s*\{[^}]*overflow:\s*visible;/);
  // .qa-tree-toolbar preserves rounded top corners now that .qa-tree-pane is overflow: visible
  assert.match(stylesCss, /\.qa-tree-toolbar\s*\{[^}]*border-radius:/);
  // .qa-filter-popover-panel anchors to left: 0; right: auto (not right: 0) with responsive width
  const panelBlock = stylesCss.match(/\.qa-filter-popover-panel\s*\{[^}]*\}/);
  assert.ok(panelBlock, '.qa-filter-popover-panel CSS rule must exist');
  assert.match(panelBlock[0], /left:\s*0;/);
  assert.match(panelBlock[0], /right:\s*auto;/);
  assert.equal(/right:\s*0;/.test(panelBlock[0]), false, '.qa-filter-popover-panel must not anchor to right: 0');
});

test('FEAT-108 review fix: QA-<SLUG> live Idle/Running status pill re-renders on runners.active and session_update across all 3 tabs', async () => {
  let latestStreamHandlers = null;
  let runnersChangedCalls = 0;
  const mockContainer = {
    innerHTML: '',
    ownerDocument: { activeElement: null },
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  };

  const appState = {
    view: 'qa',
    project: 'handoff',
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    config: { features: { qaPlugins: true } },
    runners: { onlineRunners: 1, active: [] },
    qa: createQaWorkbenchState(),
  };

  const controller = createQaWorkbenchController({
    api: {
      getQaOverview: async () => ({ ok: true, qaPluginsEnabled: true, projects: [] }),
      getProjectQa: async () => ({
        project: { slug: 'handoff', name: 'Handoff' },
        qaPluginsEnabled: true,
        onboardingStatus: 'ready',
        qaAgentItemId: 'QA-HANDOFF',
        qaMessages: [],
        state: {
          manifest_present: true,
          manifest_valid: true,
          schema_version: 2,
          tree_snapshot: makeSampleTreeSnapshot(),
        },
        staleness: { summary: { total: 2, stale: 0, fresh: 2 }, modulesById: {} },
        runs: [],
        findings: [{ id: 'f-open', tier: 'blocker', status: 'open', title: 'Open blocker' }],
        comments: [],
      }),
    },
    connectMultiItemStream: (_ids, handlers) => {
      latestStreamHandlers = handlers;
      return { close: () => {}, isClosed: () => false, reconnect: () => {} };
    },
    getState: () => appState,
    getContainer: () => mockContainer,
    onRunnersChanged: async () => {
      runnersChangedCalls += 1;
    },
  });

  // Initial load with open finding starts on Findings & Tickets tab in Idle state
  await controller.refreshView({ slug: 'handoff' });
  assert.equal(appState.qa.activeTab, 'findings');
  assert.ok(mockContainer.innerHTML.includes('<span>Idle</span>'));
  assert.equal(mockContainer.innerHTML.includes('qa-status-pill is-running'), false);

  // 1. runners.active updates (simulating refreshRunners() calling syncStream()) while on Findings tab -> Idle -> Running
  appState.runners.active = [
    { id: 'sess-qa-1', project: 'handoff', item_id: 'QA-HANDOFF', status: 'running', metadata: { qa_mode: 'bug-hunt' } },
  ];
  controller.syncStream();
  assert.ok(mockContainer.innerHTML.includes('qa-status-pill is-running'), 'Header pill must flip to Running on Findings tab');
  assert.ok(mockContainer.innerHTML.includes('<span>Running</span>'));

  // 2. runners.active clears on completion -> Running -> Idle
  appState.runners.active = [];
  controller.syncStream();
  assert.equal(mockContainer.innerHTML.includes('qa-status-pill is-running'), false, 'Header pill must flip back to Idle when runners.active clears');
  assert.ok(mockContainer.innerHTML.includes('<span>Idle</span>'));

  // 3. Switch to Tree tab and verify SSE session_update flips Idle -> Running -> Idle even if runners.active lags behind
  appState.qa.activeTab = 'tree';
  controller.render();
  assert.ok(mockContainer.innerHTML.includes('<span>Idle</span>'));

  latestStreamHandlers.session_update({
    session: { id: 'sess-qa-2', project: 'handoff', item_id: 'QA-HANDOFF', status: 'running', metadata: { qa_mode: 'bug-hunt' } },
  });
  assert.ok(mockContainer.innerHTML.includes('qa-status-pill is-running'), 'SSE session_update running must update header pill on Tree tab');

  // Even if stale runners.active still contains sess-qa-2 when completed SSE arrives, header flips immediately to Idle
  appState.runners.active = [
    { id: 'sess-qa-2', project: 'handoff', item_id: 'QA-HANDOFF', status: 'running', metadata: { qa_mode: 'bug-hunt' } },
  ];
  latestStreamHandlers.session_update({
    session: { id: 'sess-qa-2', project: 'handoff', item_id: 'QA-HANDOFF', status: 'completed', metadata: { qa_mode: 'bug-hunt' } },
  });
  assert.equal(mockContainer.innerHTML.includes('qa-status-pill is-running'), false, 'Terminal SSE session_update must flip header pill to Idle immediately');
  assert.ok(mockContainer.innerHTML.includes('<span>Idle</span>'));
  assert.ok(runnersChangedCalls >= 1, 'Terminal SSE session_update should trigger runner refresh');
});
