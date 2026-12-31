import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  QA_WORKBENCH_LENSES,
  QA_TREE_FILTERS,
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
  createQaWorkbenchState,
  resolveQaStreamItemIds,
  shouldIncludeQaLiveMessage,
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

  // Coverage from latestRun.coverage_summary
  const fromRun = computeProjectQaRollup({
    project: { slug: 'alpha', name: 'Alpha', color: '#10b981' },
    onboardingStatus: 'ready',
    state: { detected_adapter: 'node-http', stale_unknown_base: false },
    latestRun: {
      verdict: 'FAIL',
      coverage_summary: { testedCount: 6, stubbedCount: 1, notTestableCount: 2 },
    },
    counts: { openBlockers: 2, openInconveniences: 1, openFindings: 3, openComments: 4, applyingComments: 1 },
    staleness: { summary: { total: 4, stale: 1, fresh: 3 }, staleUnknownBase: false },
  });
  assert.equal(fromRun.coveragePct, 75);
  assert.equal(fromRun.coverageSource, 'run');
  assert.equal(fromRun.openBlockers, 2);
  assert.equal(fromRun.staleModules, 1);
  assert.equal(fromRun.openComments, 4);
  assert.equal(fromRun.applyingComments, 1);

  // Coverage fallback to tree assertion ratio when no run exists yet
  const fromTree = computeProjectQaRollup({
    project: { slug: 'beta', name: 'Beta', color: '#6366f1' },
    onboardingStatus: 'ready',
    state: { tree_snapshot: makeSampleTreeSnapshot(), stale_unknown_base: true },
    latestRun: null,
    counts: { openBlockers: 0 },
    staleness: { summary: { total: 2, stale: 2, fresh: 0 }, staleUnknownBase: true },
  });
  // 2 assertions + 1 not_testable => 67%
  assert.equal(fromTree.coveragePct, 67);
  assert.equal(fromTree.coverageSource, 'tree');
  assert.equal(fromTree.staleUnknownBase, true);

  // All-Projects overview HTML renders all 3 onboarding states & CTAs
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
          state: { detected_adapter: 'node-http', tree_snapshot: makeSampleTreeSnapshot() },
          latestRun: { verdict: 'PASS', coverage_summary: { testedCount: 9, notTestableCount: 1 } },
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
  assert.ok(overviewHtml.includes('90%'));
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

  // 1. Inspector tab: comment states (open deletable, applying locked with item jump, applied resolved) + Apply 1 Comment (PR) + 1 applying
  const inspectorHtml = renderProjectQaWorkbenchHtml({
    projectQa,
    uiState: {
      selectedNodeId: 'auth',
      focusedNodeId: 'auth',
      expandedIds: new Set(['auth', 'auth/login']),
      rightTab: 'inspector',
    },
    runners: { onlineRunners: 1 },
  });
  assert.ok(inspectorHtml.includes('role="tree"'));
  assert.ok(inspectorHtml.includes('role="treeitem"'));
  assert.ok(inspectorHtml.includes('aria-expanded="true"'));
  assert.ok(inspectorHtml.includes('aria-selected="true"'));
  assert.ok(inspectorHtml.includes('Apply 1 Comment (PR)'));
  assert.ok(inspectorHtml.includes('1 applying'));
  assert.ok(inspectorHtml.includes('Unknown Base'));
  assert.ok(inspectorHtml.includes('data-qa-delete-comment="c-open"'));
  assert.equal(inspectorHtml.includes('data-qa-delete-comment="c-applying"'), false, 'applying comments must not expose delete button');
  assert.ok(inspectorHtml.includes('data-qa-open-item="FEAT-101"'));
  assert.ok(inspectorHtml.includes('qa-comment-status-applied'));
  assert.ok(inspectorHtml.includes('Dangling Code Paths'));
  assert.equal(inspectorHtml.includes('<script>evil()</script>'), false);
  assert.equal(inspectorHtml.includes('<img src=x'), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(inspectorHtml), false, 'Rendered HTML must have zero inline on* handlers');

  // 2. Findings tab: grouped Confirmed Blockers & UX Inconveniences + Proof-or-Silence + triage buttons
  const findingsHtml = renderProjectQaWorkbenchHtml({
    projectQa,
    uiState: { selectedNodeId: 'auth', expandedIds: new Set(['auth']), rightTab: 'findings' },
    runners: { onlineRunners: 1 },
  });
  assert.ok(findingsHtml.includes('Confirmed Blockers (1)'));
  assert.ok(findingsHtml.includes('UX Inconveniences (1)'));
  assert.ok(findingsHtml.includes('Create Bug Ticket'));
  assert.ok(findingsHtml.includes('Mark Intended Behavior'));
  assert.ok(findingsHtml.includes('Re-verify Module'));
  assert.ok(findingsHtml.includes('Dismiss'));
  assert.ok(findingsHtml.includes('Reopen'));
  assert.ok(findingsHtml.includes('data-qa-jump-node="auth/login/valid-login"'));
  assert.equal(findingsHtml.includes('<script>evil()</script>'), false);
  assert.equal(findingsHtml.includes('<img src=x'), false);
  assert.equal(/<[^>]*\son[a-z]+\s*=/i.test(findingsHtml), false);

  // 3. QA Chat & Runs tab + kill-switch disabled state
  const chatHtml = renderProjectQaWorkbenchHtml({
    projectQa: { ...projectQa, qaPluginsEnabled: false },
    uiState: {
      selectedNodeId: 'auth',
      expandedIds: new Set(['auth']),
      rightTab: 'chat',
      composerModules: ['auth'],
      composerLenses: ['api-auth-sse-fuzzer'],
    },
    liveFeed: [{ sender: 'QA Agent', kind: 'text', text: `Live event ${xss}` }],
    qaPluginsEnabled: false,
  });
  assert.ok(chatHtml.includes('Live QA Stream'));
  assert.ok(chatHtml.includes('Recent QA Runs (1)'));
  assert.ok(chatHtml.includes('QA Agent Composer'));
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

  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(qaJs), false, 'qa-workbench.js must have zero inline on* handlers');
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
      rightTab: 'inspector',
    },
  });

  assert.ok(html.includes('Auth module note'));
  assert.ok(html.includes('Project-Level &amp; Unmapped Comments (2)'));
  assert.ok(html.includes('Root intended guardrail'));
  assert.ok(html.includes('Orphan node note'));
  assert.ok(html.includes('data-qa-delete-comment="c-root"'));
  assert.ok(html.includes('data-qa-delete-comment="c-orphan"'));
});

test('FEAT-096 review fix: QA stream subscribes to stage-qa ticket items + AGENT-<SLUG> and filters out non-QA agent messages', async () => {
  assert.equal(isQaSession({ metadata: { qa_mode: 'bug-hunt' } }), true);
  assert.equal(isQaSession({ metadata: { stage: 'qa' } }), true);
  assert.equal(isQaSession({ metadata: { stage: 'implement' } }), false);

  const itemIds = resolveQaStreamItemIds({
    projectSlug: 'handoff',
    canonicalAgentId: 'AGENT-HANDOFF',
    activeSessions: [
      { id: 's-qa-ticket', project: 'handoff', item_id: 'FEAT-096', status: 'running', metadata: { stage: 'qa' } },
      { id: 's-other-proj', project: 'other', item_id: 'FEAT-100', status: 'running', metadata: { stage: 'qa' } },
      { id: 's-non-qa', project: 'handoff', item_id: 'FEAT-097', status: 'running', metadata: { stage: 'implement' } },
    ],
  });
  assert.deepEqual(itemIds, ['AGENT-HANDOFF', 'FEAT-096']);

  // Non-QA AGENT message must be excluded; active QA session message must be included
  assert.equal(
    shouldIncludeQaLiveMessage({
      message: { session_id: 's-advisor-chat', content: 'Regular advisor chat' },
      activeQaSessionIds: new Set(['s-qa-1']),
    }),
    false
  );
  assert.equal(
    shouldIncludeQaLiveMessage({
      message: { session_id: 's-qa-1', content: 'Probing /api/health' },
      activeQaSessionIds: new Set(['s-qa-1']),
    }),
    true
  );

  // Full controller verification: stream filtering, focus restoration on Enter/SSE, and single-fetch qa_updated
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
    canonicalAgentIdForProject: (s) => `AGENT-${s.toUpperCase()}`,
    getState: () => appState,
    getContainer: () => mockContainer,
  });

  await controller.refreshView({ slug: 'handoff' });
  assert.deepEqual(streamSubscriptions[0], ['AGENT-HANDOFF', 'FEAT-096']);
  assert.equal(overviewCalls, 1);
  assert.equal(projectQaCalls, 1);

  // Incoming non-QA message on AGENT-HANDOFF must NOT enter liveFeed
  latestStreamHandlers.message({
    message: { session_id: 'unrelated-advisor', sender_name: 'agy', content: 'Private advisor reply' },
  });
  assert.equal((appState.qa.liveFeedByProject.handoff || []).length, 0);

  // Incoming live stage-qa message on FEAT-096 MUST enter liveFeed
  latestStreamHandlers.message({
    message: { session_id: 's-stage-qa', sender_name: 'qa-verifier', content: 'Running qa_http_probe' },
  });
  assert.equal(appState.qa.liveFeedByProject.handoff.length, 1);
  assert.ok(appState.qa.liveFeedByProject.handoff[0].text.includes('Running qa_http_probe'));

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
