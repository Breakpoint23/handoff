import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QA_VERDICTS,
  QA_CRITICAL_JOURNEY_SEVERITIES,
  QA_FINDING_TIERS,
  BASELINE_SANDBOX_NOT_TESTABLE,
  normalizeQaFindingTier,
  classifyQaFinding,
  evaluateQaFindingsVerdict,
  buildQaCoverageMatrix,
  buildQaCoverageSummary,
  formatQaCoverageMarkdown,
} from '../src/core/qa/coverage.js';

test('FEAT-090: 3-tier finding rubric constants and tier normalization distinguish blocker, inconvenience, and silence', () => {
  assert.deepEqual(QA_VERDICTS, {
    PASS: 'PASS',
    PASS_WITH_NOTES: 'PASS_WITH_NOTES',
    FAIL: 'FAIL',
  });
  assert.deepEqual([...QA_CRITICAL_JOURNEY_SEVERITIES], ['blocker', 'inconvenience']);

  assert.equal(QA_FINDING_TIERS.blocker.verdict, 'FAIL');
  assert.equal(QA_FINDING_TIERS.blocker.blocking, true);
  assert.equal(QA_FINDING_TIERS.blocker.allowFixLoop, true);
  assert.equal(QA_FINDING_TIERS.blocker.maxFixAttempts, 1);

  assert.equal(QA_FINDING_TIERS.inconvenience.verdict, 'PASS_WITH_NOTES');
  assert.equal(QA_FINDING_TIERS.inconvenience.blocking, false);
  assert.equal(QA_FINDING_TIERS.inconvenience.surfaceOnMergeCard, true);
  assert.equal(QA_FINDING_TIERS.inconvenience.proposalCategory, 'ux-friction');

  assert.equal(QA_FINDING_TIERS.silence.verdict, 'PASS');
  assert.equal(QA_FINDING_TIERS.silence.blocking, false);
  assert.equal(QA_FINDING_TIERS.silence.dropped, true);

  assert.equal(normalizeQaFindingTier('blocker'), 'blocker');
  assert.equal(normalizeQaFindingTier('BUG'), 'blocker');
  assert.equal(normalizeQaFindingTier('regression'), 'blocker');
  assert.equal(normalizeQaFindingTier('inconvenience'), 'inconvenience');
  assert.equal(normalizeQaFindingTier('ux-friction'), 'inconvenience');
  assert.equal(normalizeQaFindingTier('NIT'), 'inconvenience');
  assert.equal(normalizeQaFindingTier('silence'), 'silence');
  assert.equal(normalizeQaFindingTier('intended'), 'silence');
  assert.equal(normalizeQaFindingTier('unknown-tier'), null);
  assert.equal(normalizeQaFindingTier(''), null);
  assert.equal(normalizeQaFindingTier(null), null);
  assert.equal(normalizeQaFindingTier(123), null);
});

test('FEAT-090: classifyQaFinding and evaluateQaFindingsVerdict enforce blocker -> FAIL, inconvenience -> PASS_WITH_NOTES, and silence -> dropped', () => {
  const intendedBehaviors = [
    'Protected API routes return 401 when unauthenticated',
    'Empty search query returns 200 with zero results',
  ];

  // 1. Verified blocker regression -> FAIL
  const blockerRes = classifyQaFinding(
    {
      title: 'Tool calls disappear after stream completes and page reloads',
      tier: 'blocker',
      verified: true,
    },
    { intendedBehaviors }
  );
  assert.equal(blockerRes.tier, 'blocker');
  assert.equal(blockerRes.verdict, QA_VERDICTS.FAIL);
  assert.equal(blockerRes.blocking, true);
  assert.equal(blockerRes.dropped, false);

  // 2. UX friction / nit -> inconvenience -> PASS_WITH_NOTES
  const uxRes = classifyQaFinding(
    {
      title: 'Filter dropdown slightly clips long project labels on narrow viewport',
      severity: 'ux',
      verified: true,
    },
    { intendedBehaviors }
  );
  assert.equal(uxRes.tier, 'inconvenience');
  assert.equal(uxRes.verdict, QA_VERDICTS.PASS_WITH_NOTES);
  assert.equal(uxRes.blocking, false);
  assert.equal(uxRes.dropped, false);

  // 3. Finding matching declared intendedBehaviors -> silenced
  const intendedMatch = classifyQaFinding(
    {
      title: 'GET /api/projects returns 401 for unauthenticated request on protected API route',
      tier: 'blocker',
      verified: true,
    },
    { intendedBehaviors }
  );
  assert.equal(intendedMatch.tier, 'silence');
  assert.equal(intendedMatch.verdict, QA_VERDICTS.PASS);
  assert.equal(intendedMatch.dropped, true);
  assert.equal(
    intendedMatch.matchedIntendedBehavior,
    'Protected API routes return 401 when unauthenticated'
  );

  // 4. Unverified or explicitly intended or malformed findings -> silenced
  assert.equal(
    classifyQaFinding({ title: 'Maybe broken?', tier: 'blocker', verified: false }).tier,
    'silence'
  );
  assert.equal(
    classifyQaFinding({ title: 'Expected empty state', tier: 'blocker', intended: true }).tier,
    'silence'
  );
  assert.equal(classifyQaFinding(null).tier, 'silence');

  // 5. Real 500 errors, conflicting status codes, surface-only overlaps, and substring-in-word
  //    must NEVER be falsely silenced by intendedBehaviors rules
  const negativeBlockers = [
    {
      title: 'POST /api/items returns 500 Internal Server Error on valid payload',
      tier: 'bug',
      verified: true,
    },
    {
      title: 'Protected API routes return 500 on valid session',
      tier: 'blocker',
      verified: true,
    },
    {
      title: 'Empty search query returns 500 error in search results',
      tier: 'blocker',
      verified: true,
    },
    {
      title: 'Protected API routes crash on valid session',
      tier: 'blocker',
      verified: true,
    },
    {
      title: 'Protected capital routes return 14010 when unauthenticated',
      tier: 'blocker',
      verified: true,
    },
    {
      title: 'Protected API routes return 401 and also leak 500 stack trace when unauthenticated',
      tier: 'blocker',
      verified: true,
    },
  ];
  for (const finding of negativeBlockers) {
    const res = classifyQaFinding(finding, { intendedBehaviors });
    assert.equal(res.tier, 'blocker', `Expected "${finding.title}" to remain blocker`);
    assert.equal(res.verdict, QA_VERDICTS.FAIL);
    assert.equal(res.matchedIntendedBehavior, null);
  }

  // Non-status intended behavior rule must not silence a 5xx crash or surface-only overlap
  const uiIntended = ['Login button stays disabled until email and password are entered'];
  assert.equal(
    classifyQaFinding(
      { title: 'Login button crashes when email is entered', tier: 'blocker', verified: true },
      { intendedBehaviors: uiIntended }
    ).tier,
    'blocker'
  );
  assert.equal(
    classifyQaFinding(
      {
        title: 'Login button stays disabled until email and password are entered but returns 500',
        tier: 'blocker',
        verified: true,
      },
      { intendedBehaviors: uiIntended }
    ).tier,
    'blocker'
  );
  assert.equal(
    classifyQaFinding(
      {
        title: 'Login button stays disabled until email and password are entered',
        tier: 'blocker',
        verified: true,
      },
      { intendedBehaviors: uiIntended }
    ).tier,
    'silence'
  );

  // 6. Verdict aggregation
  const passOnly = evaluateQaFindingsVerdict(
    [
      { title: 'Protected API route returned 401 when unauthenticated', tier: 'blocker' },
      { title: 'Speculative race condition', tier: 'blocker', verified: false },
    ],
    { intendedBehaviors }
  );
  assert.equal(passOnly.verdict, QA_VERDICTS.PASS);
  assert.equal(passOnly.blockers.length, 0);
  assert.equal(passOnly.inconveniences.length, 0);
  assert.equal(passOnly.silenced.length, 2);

  const passWithNotes = evaluateQaFindingsVerdict(
    [
      { title: 'Button spacing slightly uneven', tier: 'nit' },
      { title: 'Protected API route returns 401 when unauthenticated', tier: 'blocker' },
    ],
    { intendedBehaviors }
  );
  assert.equal(passWithNotes.verdict, QA_VERDICTS.PASS_WITH_NOTES);
  assert.equal(passWithNotes.blockers.length, 0);
  assert.equal(passWithNotes.inconveniences.length, 1);
  assert.equal(passWithNotes.silenced.length, 1);

  const failVerdict = evaluateQaFindingsVerdict(
    [
      { title: 'Button spacing slightly uneven', tier: 'inconvenience' },
      { title: 'Chat thread crashes after reload', tier: 'regression' },
    ],
    { intendedBehaviors }
  );
  assert.equal(failVerdict.verdict, QA_VERDICTS.FAIL);
  assert.equal(failVerdict.counts.blockers, 1);
  assert.equal(failVerdict.counts.inconveniences, 1);
  assert.equal(failVerdict.counts.silenced, 0);
});

test('FEAT-090: buildQaCoverageMatrix deterministically surfaces baseline sandbox boundaries, missing Chromium, missing Python/uvicorn, and declared stubs/blind spots', () => {
  const manifest = {
    schemaVersion: 1,
    runtime: { adapter: 'node-http', entry: 'src/server.js' },
    readiness: { method: 'GET', path: '/api/health', expectedStatus: [200] },
    surfaces: {
      uiRoutes: ['/', '/items'],
      apiSpecPath: 'docs/openapi.yaml',
      criticalJourneys: [
        {
          name: 'Create item and verify reload',
          route: '/items',
          severity: 'blocker',
          assertions: ['Item persists after reload', 'No console errors'],
        },
        {
          name: 'Compact mobile nav',
          route: '/',
          severity: 'inconvenience',
        },
      ],
      intendedBehaviors: ['Protected endpoints return 401 without session cookie'],
      stubbedCapabilities: ['Deterministic fake LLM stream under HANDOFF_QA_SANDBOX=1'],
      notTestable: ['WebSocket reverse proxy TLS termination in production nginx'],
    },
    mcpServers: [{ name: 'handoff-mcp', runtime: 'node', entry: 'bin/handoff-mcp.js' }],
    plugins: ['smoke', 'http-fuzzer'],
  };

  // Case 1: Chromium unavailable -> browser UI moves to notTestable with setup-qa-browser guidance
  const noBrowser = buildQaCoverageMatrix({
    manifest,
    browser: {
      available: false,
      source: 'none',
      detail: 'No QA Chromium installation found.',
      hint: 'Run `handoff setup-qa-browser` to install Playwright Chromium.',
    },
    python: { available: true, executable: 'python3' },
  });

  // Deterministic repeatability check
  const noBrowserRepeat = buildQaCoverageMatrix({
    manifest,
    browser: {
      available: false,
      source: 'none',
      detail: 'No QA Chromium installation found.',
      hint: 'Run `handoff setup-qa-browser` to install Playwright Chromium.',
    },
    python: { available: true, executable: 'python3' },
  });
  assert.deepEqual(noBrowser, noBrowserRepeat);

  assert.ok(noBrowser.tested.some((x) => x.id === 'runtime-node-http'));
  assert.ok(noBrowser.tested.some((x) => x.id === 'surface-ui-routes' && x.area.includes('/items')));
  assert.ok(noBrowser.tested.some((x) => x.id === 'surface-api-spec'));
  assert.ok(noBrowser.tested.some((x) => x.id === 'surface-mcp-servers'));
  assert.ok(noBrowser.tested.some((x) => x.id === 'qa-plugins' && x.area.includes('http-fuzzer')));
  assert.ok(noBrowser.tested.some((x) => x.area.includes('Create item and verify reload') && x.area.includes('2 assertions')));
  assert.ok(noBrowser.tested.some((x) => x.area.includes('[inconvenience]')));

  assert.equal(noBrowser.stubbed.length, 1);
  assert.match(noBrowser.stubbed[0].area, /Deterministic fake LLM stream/);

  const browserEntry = noBrowser.notTestable.find((x) => x.id === 'browser-ui-chromium');
  assert.ok(browserEntry, 'Missing Chromium must be explicitly placed in notTestable');
  assert.match(browserEntry.remediation, /setup-qa-browser/);

  // Project-declared blind spot and all baseline sandbox boundaries must be in notTestable
  assert.ok(
    noBrowser.notTestable.some((x) => /WebSocket reverse proxy TLS/.test(x.area)),
    'Declared surfaces.notTestable must be merged into notTestable'
  );
  for (const base of BASELINE_SANDBOX_NOT_TESTABLE) {
    assert.ok(
      noBrowser.notTestable.some((x) => x.id === base.id),
      `Baseline boundary ${base.id} must always appear in notTestable`
    );
  }

  const noBrowserSummary = buildQaCoverageSummary(noBrowser);
  assert.equal(noBrowserSummary.browserTested, false);
  assert.equal(noBrowserSummary.stubbedCount, 1);
  assert.match(noBrowserSummary.summary, /Chromium UI unavailable/);

  // Case 2: Chromium available + post-run execution inputs + diffScopedOut
  const withBrowserAndExec = buildQaCoverageMatrix({
    manifest,
    browser: { available: true, source: 'managed-dir', detail: 'Chromium ready in ~/.handoff/qa-browser' },
    activePlugins: ['smoke'],
    executedTools: ['qa_http_probe', 'qa_browser_navigate', 'qa_http_probe'],
    executedJourneys: [{ name: 'Create item and verify reload', route: '/items' }],
    diffScopedOut: ['Billing export PDF layout'],
  });
  assert.ok(withBrowserAndExec.tested.some((x) => x.id === 'browser-ui-chromium'));
  assert.equal(
    withBrowserAndExec.notTestable.some((x) => x.id === 'browser-ui-chromium'),
    false
  );
  assert.ok(
    withBrowserAndExec.tested.some(
      (x) => x.id === 'qa-executed-tools' && x.area === 'Executed QA MCP tools (qa_http_probe, qa_browser_navigate)'
    )
  );
  assert.ok(
    withBrowserAndExec.notTestable.some(
      (x) => x.source === 'diff-scope' && x.area === 'Billing export PDF layout'
    )
  );
  assert.equal(buildQaCoverageSummary(withBrowserAndExec).browserTested, true);

  // Case 3: Missing manifest (both with missing browser AND with available browser)
  const missingManifest = buildQaCoverageMatrix({
    manifest: null,
    browser: { available: false, source: 'none' },
  });
  assert.equal(missingManifest.tested.length, 0);
  assert.ok(missingManifest.notTestable.some((x) => x.id === 'qa-contract-missing'));
  assert.ok(missingManifest.notTestable.some((x) => x.id === 'browser-ui-chromium'));

  const missingManifestWithBrowser = buildQaCoverageMatrix({
    manifest: null,
    browser: { available: true, source: 'managed-dir', detail: 'Chromium ready' },
  });
  assert.equal(
    missingManifestWithBrowser.tested.length,
    0,
    'Missing .handoff/qa.json must not claim browser UI as testable'
  );
  assert.ok(missingManifestWithBrowser.notTestable.some((x) => x.id === 'qa-contract-missing'));
  assert.equal(buildQaCoverageSummary(missingManifestWithBrowser).browserTested, false);

  // Case 4: Unbootable Python runtimes must not claim manifest surfaces or Chromium as testable
  const missingUvicorn = buildQaCoverageMatrix({
    manifest: {
      schemaVersion: 1,
      runtime: { adapter: 'python-uvicorn', entry: 'app:create_app', factory: true },
      surfaces: {
        uiRoutes: ['/', '/dashboard'],
        apiSpecPath: 'openapi.yaml',
        criticalJourneys: [{ name: 'Load dashboard', route: '/dashboard' }],
      },
      plugins: ['smoke'],
    },
    python: { available: true, executable: '.venv/bin/python', uvicornAvailable: false },
    browser: { available: true, source: 'ws-endpoint' },
  });
  assert.equal(
    missingUvicorn.tested.length,
    0,
    'Unbootable python-uvicorn must not populate tested with manifest preview surfaces or browser UI'
  );
  assert.ok(missingUvicorn.notTestable.some((x) => x.id === 'runtime-uvicorn-missing'));
  assert.equal(buildQaCoverageSummary(missingUvicorn).browserTested, false);

  const missingPython = buildQaCoverageMatrix({
    manifest: {
      schemaVersion: 1,
      runtime: { adapter: 'python-module', entry: 'my_app.web' },
      surfaces: { uiRoutes: ['/'], criticalJourneys: ['Boot home'] },
      plugins: ['smoke'],
    },
    python: { available: false, executable: 'python3' },
    browser: { available: true, source: 'managed-dir' },
  });
  assert.equal(missingPython.tested.length, 0);
  assert.ok(missingPython.notTestable.some((x) => x.id === 'runtime-python-missing'));

  // Case 5: Long (>64-char) distinct declarations sharing the same prefix are never dropped by ID collision
  const sharedPrefix = 'a'.repeat(72);
  const longPrefixMatrix = buildQaCoverageMatrix({
    manifest: {
      schemaVersion: 1,
      runtime: { adapter: 'static-dir', dir: 'public' },
      surfaces: {
        criticalJourneys: [`${sharedPrefix}-journey-alpha`, `${sharedPrefix}-journey-beta`],
        stubbedCapabilities: [
          `${sharedPrefix}-stub-alpha`,
          `${sharedPrefix}-stub-beta`,
          `${sharedPrefix}-stub-alpha`, // exact duplicate still deduped
        ],
        notTestable: [`${sharedPrefix}-blindspot-alpha`, `${sharedPrefix}-blindspot-beta`],
      },
    },
    browser: { available: true, source: 'managed-dir' },
    diffScopedOut: [`${sharedPrefix}-diff-alpha`, `${sharedPrefix}-diff-beta`],
  });
  const journeyAreas = longPrefixMatrix.tested
    .filter((x) => x.area.startsWith('Critical journey:'))
    .map((x) => x.area);
  assert.equal(journeyAreas.length, 2);
  assert.equal(longPrefixMatrix.stubbed.length, 2);
  assert.notEqual(longPrefixMatrix.stubbed[0].id, longPrefixMatrix.stubbed[1].id);
  const declaredBlindspots = longPrefixMatrix.notTestable.filter((x) => x.source === 'manifest');
  assert.equal(declaredBlindspots.length, 2);
  assert.notEqual(declaredBlindspots[0].id, declaredBlindspots[1].id);
  const diffEntries = longPrefixMatrix.notTestable.filter((x) => x.source === 'diff-scope');
  assert.equal(diffEntries.length, 2);
  assert.notEqual(diffEntries[0].id, diffEntries[1].id);

  // Case 6: mcp-stdio omits browser gate

  const mcpOnly = buildQaCoverageMatrix({
    manifest: {
      schemaVersion: 1,
      runtime: { adapter: 'mcp-stdio', entry: 'bin/mcp.js' },
      plugins: ['mcp-contract'],
    },
    browser: { available: false, source: 'none' },
  });
  assert.ok(mcpOnly.tested.some((x) => x.id === 'runtime-mcp-stdio'));
  assert.equal(
    mcpOnly.notTestable.some((x) => x.id === 'browser-ui-chromium'),
    false,
    'mcp-stdio projects should not flag browser UI as missing'
  );
  assert.doesNotMatch(buildQaCoverageSummary(mcpOnly).summary, /Chromium/);
});

test('FEAT-090: formatQaCoverageMarkdown renders deterministic 3-bucket Tested / Stubbed / Cannot Be Tested report', () => {
  const matrix = buildQaCoverageMatrix({
    manifest: {
      schemaVersion: 1,
      runtime: { adapter: 'static-dir', dir: 'public' },
      readiness: { method: 'GET', path: '/', expectedStatus: [200] },
      surfaces: { uiRoutes: ['/'], stubbedCapabilities: [], notTestable: [] },
      plugins: ['smoke'],
    },
    browser: { available: false, source: 'none' },
  });

  const md = formatQaCoverageMarkdown(matrix);
  assert.match(md, /^### QA Coverage Matrix/);
  assert.match(md, /\*\*Tested \(\d+\):\*\*/);
  assert.match(md, /\*\*Stubbed \(0\):\*\*\n- _None declared\._/);
  assert.match(md, /\*\*Cannot Be Tested \(\d+\):\*\*/);
  assert.match(md, /setup-qa-browser/);
  assert.match(md, /Live external APIs & production LLM providers/);

  const noRemediation = formatQaCoverageMarkdown(matrix, {
    heading: '## Coverage',
    includeRemediation: false,
  });
  assert.match(noRemediation, /^## Coverage/);
  assert.doesNotMatch(noRemediation, /Remediation:/);
});
