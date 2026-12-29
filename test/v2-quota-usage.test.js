import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseAgyUsageOutput,
  parseRetryAfterSeconds,
  classifyQuotaError,
  probeAgyQuota,
  probeOpenCodeQuota,
  probeGeminiQuota,
  probeAllHarnessQuotas,
  buildQuotaStatus,
  recommendFailoverHarnesses,
  aggregateUsageSessions,
} from '../src/core/quota.js';
import { DbStore } from '../src/core/db-store.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import {
  formatQuotaStatusMeta,
  getQuotaHealthBadgeCount,
  getFailoverCandidates,
  renderQuotaAlertCardHtml,
  renderComposerQuotaBannerHtml,
  renderQuotaDashboardHtml,
} from '../public/js/modules/quota-dashboard.js';

test('parseAgyUsageOutput & harness quota probes normalize JSON, text, auth, and runtime signals', async () => {
  const fixedNow = new Date('2026-12-14T18:00:00.000Z');

  // 1. JSON output with remainingFraction + buckets
  const jsonOut = JSON.stringify({
    plan: 'Google AI Ultra',
    buckets: [
      {
        id: 'weekly-pro',
        label: 'Weekly Pro Quota',
        remainingFraction: 0.15,
        resetAt: '2026-12-17T00:00:00.000Z',
      },
      {
        id: 'flash',
        label: 'Flash Quota',
        used: 200,
        limit: 1000,
      },
    ],
  });
  const parsedJson = parseAgyUsageOutput(jsonOut, '', { now: fixedNow });
  assert.equal(parsedJson.status, 'warning');
  assert.equal(parsedJson.plan, 'Google AI Ultra');
  assert.equal(parsedJson.buckets.length, 2);
  assert.equal(parsedJson.percentUsed, 85);
  assert.equal(parsedJson.percentRemaining, 15);
  assert.equal(parsedJson.resetAt, '2026-12-17T00:00:00.000Z');
  assert.match(parsedJson.resetText, /in 2d 6h/);

  // 2. Plain-text fallback
  const textOut = [
    'Plan: Pro',
    'Weekly Quota: 92% used (resets in 1d 4h)',
    'Daily Requests: 450 / 1000',
  ].join('\n');
  const parsedText = parseAgyUsageOutput(textOut, '', { now: fixedNow });
  assert.equal(parsedText.plan, 'Pro');
  assert.equal(parsedText.buckets.length, 2);
  assert.equal(parsedText.percentUsed, 92);
  assert.equal(parsedText.status, 'warning');

  // 3. Unauthenticated detection
  const unauth = parseAgyUsageOutput('', 'Error: Not logged in. Please run agy login.', { now: fixedNow });
  assert.equal(unauth.status, 'unauthenticated');

  // 4. probeAgyQuota falls back from --json to plain usage when --json is unsupported
  const calls = [];
  const agySnap = await probeAgyQuota({
    command: 'agy',
    now: fixedNow,
    execFn: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args.includes('--json')) {
        return { ok: false, code: 2, enoent: false, stdout: '', stderr: 'unknown flag: --json' };
      }
      return { ok: true, code: 0, enoent: false, stdout: 'Weekly: 100% used (resets in 2d)', stderr: '' };
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(agySnap.status, 'exhausted');
  assert.equal(agySnap.percentUsed, 100);

  // 5. probeOpenCodeQuota & probeGeminiQuota merge active runtime signals
  const activeAlert = classifyQuotaError({
    stderr: 'HTTP 429 Too Many Requests. Retry-After: 120',
    harness: 'opencode',
    now: fixedNow,
  });
  const fakeFs = { existsSync: (p) => String(p).includes('oauth_creds.json') };
  const ocSnap = await probeOpenCodeQuota({
    installed: true,
    authenticated: true,
    env: { GEMINI_API_KEY: 'test-key' },
    fsImpl: fakeFs,
    now: fixedNow,
    runtimeSignal: activeAlert,
  });
  assert.equal(ocSnap.status, 'rate_limited');
  assert.equal(ocSnap.plan, 'Google/Gemini');
  assert.equal(ocSnap.lastAlert.code, 'RATE_LIMITED');

  const gemSnap = await probeGeminiQuota({
    installed: true,
    authenticated: true,
    env: { HOME: '/tmp/fake-home' },
    fsImpl: fakeFs,
    now: fixedNow,
  });
  assert.equal(gemSnap.status, 'ok');
  assert.equal(gemSnap.plan, 'Google OAuth');

  // 6. probeAllHarnessQuotas handles mix of installed & unavailable harnesses
  const allSnap = await probeAllHarnessQuotas({
    harnesses: [
      { id: 'agy', installed: true, authenticated: true, command: 'agy' },
      { id: 'opencode', installed: true, authenticated: true, command: 'opencode' },
      { id: 'gemini', installed: false, authenticated: false, command: 'gemini' },
    ],
    execFn: async () => ({
      ok: true,
      code: 0,
      enoent: false,
      stdout: JSON.stringify({ weekly: { percentUsed: 40 } }),
      stderr: '',
    }),
    fsImpl: fakeFs,
    env: { GEMINI_API_KEY: 'k' },
    now: fixedNow,
  });
  assert.equal(allSnap.harnesses.agy.status, 'ok');
  assert.equal(allSnap.harnesses.agy.percentUsed, 40);
  assert.equal(allSnap.harnesses.opencode.status, 'ok');
  assert.equal(allSnap.harnesses.gemini.status, 'unavailable');
});

test('classifyQuotaError distinguishes weekly quota, hard quota, HTTP 429, and non-quota errors', () => {
  const fixedNow = new Date('2026-12-14T18:00:00.000Z');

  const weekly = classifyQuotaError({
    stderr: 'Error: Antigravity weekly usage limit reached. Resets in 3d 2h.',
    harness: 'agy',
    model: 'pro',
    code: 1,
    now: fixedNow,
  });
  assert.ok(weekly);
  assert.equal(weekly.kind, 'weekly_quota_exhausted');
  assert.equal(weekly.code, 'WEEKLY_QUOTA_EXHAUSTED');
  assert.equal(weekly.severity, 'critical');
  assert.equal(weekly.status, 'exhausted');
  assert.equal(weekly.retryAfterSeconds, 3 * 86400 + 2 * 3600);
  assert.match(weekly.resetText, /in 3d 2h/);

  const hardQuota = classifyQuotaError({
    error: 'API failed: insufficient_quota — you exceeded your current quota',
    harness: 'gemini',
    now: fixedNow,
  });
  assert.ok(hardQuota);
  assert.equal(hardQuota.kind, 'quota_exhausted');
  assert.equal(hardQuota.code, 'QUOTA_EXHAUSTED');
  assert.equal(hardQuota.severity, 'critical');

  const rateLimit = classifyQuotaError({
    stderr: 'HTTP 429 Too Many Requests: rate limit exceeded. Retry-After: 45',
    harness: 'opencode',
    model: 'google/gemini-2.5-pro',
    now: fixedNow,
  });
  assert.ok(rateLimit);
  assert.equal(rateLimit.kind, 'rate_limited');
  assert.equal(rateLimit.code, 'RATE_LIMITED');
  assert.equal(rateLimit.severity, 'warning');
  assert.equal(rateLimit.httpStatus, 429);
  assert.equal(rateLimit.retryAfterSeconds, 45);
  assert.equal(rateLimit.resetText, 'in 45s');

  const resourceExhausted = classifyQuotaError({
    stderr: 'googleapi: Error 429: RESOURCE_EXHAUSTED: requests per minute exceeded',
    harness: 'gemini',
    now: fixedNow,
  });
  assert.ok(resourceExhausted);
  assert.equal(resourceExhausted.kind, 'rate_limited');
  assert.equal(resourceExhausted.httpStatus, 429);

  // Leading non-duration words ("in", "wait", "after") must not prevent matching later duration
  assert.equal(
    parseRetryAfterSeconds('Error in request: please wait, quota exceeded. Resets in 2d 5h.', fixedNow.getTime()),
    2 * 86400 + 5 * 3600
  );
  assert.equal(
    parseRetryAfterSeconds('Error in 429 handler: please wait, try again in 45s.', fixedNow.getTime()),
    45
  );

  // Non-quota failures must return null
  assert.equal(
    classifyQuotaError({
      stderr: 'TypeError: Cannot read properties of undefined (reading "map")',
      error: 'Process exited with code 1',
      harness: 'agy',
      now: fixedNow,
    }),
    null
  );
});

test('aggregateUsageSessions & DbStore SQL queries compute daily/weekly rollups by harness, model, and project', async () => {
  const fixedNow = new Date('2026-12-14T18:00:00.000Z');
  const sampleRows = [
    {
      id: 's1',
      project_slug: 'handoff',
      parent_session_id: null,
      harness: 'agy',
      model: 'pro',
      status: 'completed',
      input_tokens: 1000,
      output_tokens: 500,
      thinking_tokens: 100,
      cache_read_tokens: 500,
      total_tokens: 1600,
      num_turns: 3,
      duration_ms: 12000,
      metadata: {},
      finished_at: '2026-12-14T15:00:00.000Z',
    },
    {
      id: 's2',
      project_slug: 'handoff',
      parent_session_id: null,
      harness: 'opencode',
      model: 'google/gemini-2.5-pro',
      status: 'failed',
      input_tokens: 400,
      output_tokens: 100,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 500,
      num_turns: 1,
      duration_ms: 4000,
      metadata: { quota_alert: { code: 'RATE_LIMITED' } },
      finished_at: '2026-12-14T16:00:00.000Z',
    },
    {
      id: 's3',
      project_slug: 'alpha',
      parent_session_id: null,
      harness: 'gemini',
      model: 'gemini-2.5-flash',
      status: 'completed',
      input_tokens: 2000,
      output_tokens: 1000,
      thinking_tokens: 0,
      cache_read_tokens: 1000,
      total_tokens: 3000,
      num_turns: 2,
      duration_ms: 8000,
      metadata: {},
      finished_at: '2026-12-12T10:00:00.000Z',
    },
    {
      id: 'sub1',
      project_slug: 'handoff',
      parent_session_id: 's1',
      harness: 'agy',
      model: 'flash',
      status: 'completed',
      input_tokens: 200,
      output_tokens: 100,
      total_tokens: 300,
      duration_ms: 2000,
      metadata: {},
      finished_at: '2026-12-14T15:00:00.000Z',
    },
  ];

  const rollup = aggregateUsageSessions(sampleRows, { days: 7, now: fixedNow });
  assert.equal(rollup.daily.length, 7);
  assert.equal(rollup.totals.sessions, 3); // subagent excluded by default
  assert.equal(rollup.totals.totalTokens, 5100);
  assert.equal(rollup.totals.durationMs, 24000);
  assert.equal(rollup.totals.quotaAlertSessions, 1);
  assert.equal(rollup.windows.today.sessions, 2);
  assert.equal(rollup.windows.today.totalTokens, 2100);
  assert.equal(rollup.windows.weekly.totalTokens, 5100);
  assert.equal(rollup.byHarness.length, 3);
  assert.equal(rollup.byHarness[0].harness, 'gemini');
  assert.equal(rollup.byModel.length, 3);
  assert.equal(rollup.byProject.length, 2);
  assert.equal(rollup.byProject[0].project, 'alpha');

  // Including subagents counts sub1
  const withSubs = aggregateUsageSessions(sampleRows, { days: 7, includeSubagents: true, now: fixedNow });
  assert.equal(withSubs.totals.sessions, 4);
  assert.equal(withSubs.totals.totalTokens, 5400);

  // Filtered by project
  const filtered = aggregateUsageSessions(sampleRows, { days: 7, project: 'handoff', now: fixedNow });
  assert.equal(filtered.totals.sessions, 2);
  assert.equal(filtered.totals.totalTokens, 2100);

  // Daily per-harness fallback matches rollup total when total_tokens is omitted
  const fallbackRollup = aggregateUsageSessions(
    [
      {
        project_slug: 'handoff',
        harness: 'agy',
        input_tokens: 300,
        output_tokens: 200,
        thinking_tokens: 50,
        finished_at: '2026-12-14T15:00:00.000Z',
      },
    ],
    { days: 1, now: fixedNow }
  );
  assert.equal(fallbackRollup.totals.totalTokens, 550);
  assert.equal(fallbackRollup.daily[0].byHarness.agy.totalTokens, 550);

  // Verify DbStore SQL methods execute cleanly against a mocked pg pool
  const queries = [];
  const fakePool = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes("metadata ? 'quota_alert'")) {
        return {
          rows: [
            {
              id: 's2',
              item_id: 'FEAT-018',
              project_slug: 'handoff',
              harness: 'opencode',
              model: 'google/gemini-2.5-pro',
              metadata: { quota_alert: { code: 'RATE_LIMITED', occurredAt: '2026-12-14T16:00:00.000Z' } },
              finished_at: new Date('2026-12-14T16:00:00.000Z'),
            },
          ],
        };
      }
      return { rows: sampleRows };
    },
  };
  const dbStore = new DbStore(fakePool);
  const sqlSummary = await dbStore.getUsageSummary({ days: 7, project: 'handoff', now: fixedNow });
  assert.equal(sqlSummary.totals.sessions, 2);
  const sqlAlerts = await dbStore.listRecentQuotaAlerts({ hours: 24, limit: 10 });
  assert.equal(sqlAlerts.length, 1);
  assert.equal(sqlAlerts[0].itemId, 'FEAT-018');
  assert.equal(queries.length, 2);
});

test('End-to-end: runner quota probes -> /api/quota -> 429/weekly quota alert in chat -> 1-click failover & /api/usage/summary', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff' });
  const item = await store.createItem({
    project: 'handoff',
    type: 'feature',
    title: 'Quota monitoring verification',
    status: 'todo',
  });

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'quota-secret',
    auth: { password: '', passwordHash: '' },
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-quota-test-'));

  try {
    const authHeaders = {
      Authorization: 'Bearer quota-secret',
      'Content-Type': 'application/json',
    };

    await store.updateHarnessSettings({
      orchestration: { stages: { review: { enabled: false } } },
    });

    // 1. Dispatch a session on `agy`
    const firstDispatch = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        action: 'work',
        content: 'Implement feature X',
        harness: 'agy',
        model: 'pro',
      }),
    });
    assert.equal(firstDispatch.status, 201);

    const registry = createDefaultHarnessRegistry();
    const detectedMock = {
      defaultHarness: 'agy',
      installedIds: ['agy', 'opencode', 'gemini'],
      harnesses: registry.getStaticCatalog().map((h) => ({
        ...h,
        installed: true,
        authenticated: true,
      })),
    };

    const probeSnapshots = [];
    const mockProbeQuotas = async ({ runtimeSignals }) => {
      const agySig = runtimeSignals.get('agy') || null;
      const snap = {
        checkedAt: new Date().toISOString(),
        intervalMs: 60000,
        harnesses: {
          agy: {
            harness: 'agy',
            status: agySig ? 'exhausted' : 'warning',
            source: 'cli',
            checkedAt: new Date().toISOString(),
            plan: 'Ultra',
            buckets: [
              {
                id: 'weekly',
                label: 'Weekly Quota',
                percentUsed: agySig ? 100 : 88,
                percentRemaining: agySig ? 0 : 12,
                status: agySig ? 'exhausted' : 'warning',
              },
            ],
            percentUsed: agySig ? 100 : 88,
            percentRemaining: agySig ? 0 : 12,
            lastAlert: agySig,
            summary: agySig ? agySig.message : '88% used',
          },
          opencode: {
            harness: 'opencode',
            status: 'ok',
            source: 'probe',
            checkedAt: new Date().toISOString(),
            plan: 'Google/Gemini',
            buckets: [],
            percentUsed: null,
            percentRemaining: null,
            summary: 'Ready (Google/Gemini)',
          },
          gemini: {
            harness: 'gemini',
            status: 'ok',
            source: 'probe',
            checkedAt: new Date().toISOString(),
            plan: 'Google OAuth',
            buckets: [],
            percentUsed: null,
            percentRemaining: null,
            summary: 'Ready (Google OAuth)',
          },
        },
      };
      probeSnapshots.push(snap);
      return snap;
    };

    // Simulate agy failing with weekly quota exhaustion on ACP
    const acpFailQuota = async () => ({
      ok: false,
      code: 1,
      error: 'Weekly quota limit reached on Antigravity. Resets in 2d 5h.',
      stderr: 'HTTP 429 RESOURCE_EXHAUSTED: weekly quota exhausted',
      response: '',
      usage: { input_tokens: 150, output_tokens: 0, cache_read_tokens: 50, total_tokens: 150 },
      numTurns: 0,
      durationMs: 1200,
    });

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'quota-secret',
        runnerId: 'runner-quota-1',
        runnerName: 'quota-vps',
        projectPaths: { handoff: tmpDir },
      },
      once: true,
      logsDir: path.join(tmpDir, 'logs'),
      harnessRegistry: registry,
      detectHarnessesFn: async () => detectedMock,
      probeQuotasFn: mockProbeQuotas,
      acpSpawnFn: acpFailQuota,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      logger: { log() {}, error() {} },
    });

    // Probe ran on startup + immediately after quota failure
    assert.ok(probeSnapshots.length >= 2);

    // 2. Verify /api/quota reflects exhausted agy + healthy failover options (opencode, gemini)
    const quotaRes = await fetch(`${baseUrl}/api/quota`, { headers: authHeaders }).then((r) => r.json());
    assert.equal(quotaRes.overallStatus, 'degraded');
    assert.equal(quotaRes.byHarness.agy.status, 'exhausted');
    assert.equal(quotaRes.byHarness.opencode.status, 'ok');
    assert.ok(quotaRes.failoverOptions.some((o) => o.harness === 'opencode'));
    assert.equal(quotaRes.recentAlerts.length, 1);
    assert.equal(quotaRes.recentAlerts[0].code, 'WEEKLY_QUOTA_EXHAUSTED');

    // Verify /api/bootstrap also includes quota
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders }).then((r) => r.json());
    assert.equal(bootRes.quota.byHarness.agy.status, 'exhausted');

    // 3. Verify chat thread contains structured `quota_alert` message with failover_options
    const chatRes = await fetch(`${baseUrl}/api/items/${item.id}/chat`, { headers: authHeaders }).then((r) =>
      r.json()
    );
    const alertMsg = chatRes.messages.find((m) => m.kind === 'quota_alert');
    assert.ok(alertMsg, 'Expected quota_alert message in chat timeline');
    assert.equal(alertMsg.sender_type, 'system');
    assert.equal(alertMsg.metadata.quota_alert.code, 'WEEKLY_QUOTA_EXHAUSTED');
    assert.ok(Array.isArray(alertMsg.metadata.failover_options));
    assert.ok(alertMsg.metadata.failover_options.some((o) => o.harness === 'opencode'));

    // 4. Perform 1-click failover: dispatch retry on `opencode` and verify success without false-positive quota alert
    const failoverDispatch = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        action: 'work',
        content: 'Implement feature X',
        harness: 'opencode',
        model: 'google/gemini-2.5-pro',
      }),
    });
    assert.equal(failoverDispatch.status, 201);

    const acpSuccessOnOpenCode = async () => ({
      ok: true,
      code: 0,
      externalSessionId: 'oc-sess-77',
      response: 'Implemented HTTP 429 handling and weekly quota detection cleanly.',
      usage: { input_tokens: 900, output_tokens: 450, cache_read_tokens: 300, total_tokens: 1350 },
      numTurns: 2,
      durationMs: 3500,
    });

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'quota-secret',
        runnerId: 'runner-quota-1',
        runnerName: 'quota-vps',
        projectPaths: { handoff: tmpDir },
      },
      once: true,
      logsDir: path.join(tmpDir, 'logs'),
      harnessRegistry: registry,
      detectHarnessesFn: async () => detectedMock,
      probeQuotasFn: mockProbeQuotas,
      acpSpawnFn: acpSuccessOnOpenCode,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      logger: { log() {}, error() {} },
    });

    const chatAfter = await fetch(`${baseUrl}/api/items/${item.id}/chat`, { headers: authHeaders }).then((r) =>
      r.json()
    );
    // Still only 1 quota_alert (no false positive from successful response mentioning "429")
    assert.equal(chatAfter.messages.filter((m) => m.kind === 'quota_alert').length, 1);
    assert.equal(chatAfter.item.chat_harness, 'opencode');
    assert.equal(chatAfter.item.chat_id, 'oc-sess-77');

    // 5. Verify /api/usage/summary aggregates both runs by harness, model, and project
    const usageRes = await fetch(`${baseUrl}/api/usage/summary?days=7`, { headers: authHeaders }).then((r) =>
      r.json()
    );
    assert.equal(usageRes.totals.sessions, 2);
    assert.equal(usageRes.totals.totalTokens, 1500);
    assert.equal(usageRes.totals.quotaAlertSessions, 1);
    assert.equal(usageRes.totals.durationMs, 4700);
    assert.equal(usageRes.byHarness.length, 2);
    assert.equal(usageRes.byProject.length, 1);
    assert.equal(usageRes.byProject[0].project, 'handoff');

    // Filtered by harness=opencode
    const ocOnly = await fetch(`${baseUrl}/api/usage/summary?range=7d&harness=opencode`, {
      headers: authHeaders,
    }).then((r) => r.json());
    assert.equal(ocOnly.totals.sessions, 1);
    assert.equal(ocOnly.totals.totalTokens, 1350);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Web UI quota-dashboard module renders quota bars, failover buttons, composer banner, and escapes HTML', () => {
  const quota = buildQuotaStatus({
    defaultHarness: 'agy',
    harnessesCatalog: {
      defaultHarness: 'agy',
      harnesses: [
        {
          id: 'agy',
          name: 'Antigravity (agy)',
          installed: true,
          authenticated: true,
          models: [{ id: 'pro', name: 'Pro', tier: 'pro' }],
        },
        {
          id: 'opencode',
          name: 'OpenCode',
          installed: true,
          authenticated: true,
          models: [{ id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro', isDefault: true }],
        },
      ],
    },
    runners: [
      {
        id: 'vps-1',
        is_online: true,
        capabilities: {
          quota: {
            checkedAt: new Date().toISOString(),
            harnesses: {
              agy: {
                harness: 'agy',
                status: 'exhausted',
                percentUsed: 100,
                percentRemaining: 0,
                resetText: 'in 2d',
                buckets: [{ id: 'weekly', label: 'Weekly Quota', percentUsed: 100, percentRemaining: 0, status: 'exhausted' }],
                summary: 'Weekly quota exhausted',
              },
              opencode: {
                harness: 'opencode',
                status: 'ok',
                summary: 'Ready',
              },
            },
          },
        },
      },
    ],
  });

  assert.equal(getQuotaHealthBadgeCount(quota), 1);
  assert.equal(formatQuotaStatusMeta('degraded').label, 'Degraded');
  assert.equal(formatQuotaStatusMeta('degraded').tone, 'warn');
  const candidates = getFailoverCandidates(quota, null, 'agy');
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].harness, 'opencode');
  assert.equal(candidates[0].model, 'google/gemini-2.5-pro');

  // Chat alert card HTML + XSS escaping
  const alertHtml = renderQuotaAlertCardHtml(
    {
      kind: 'quota_alert',
      created_at: new Date().toISOString(),
      content: 'Weekly quota exhausted',
      metadata: {
        harness: 'agy',
        quota_alert: {
          code: 'WEEKLY_QUOTA_EXHAUSTED',
          severity: 'critical',
          harness: 'agy',
          title: 'Weekly Quota Exhausted <script>alert(1)</script>',
          message: 'Switch harness now',
          excerpt: '<b>429</b>',
          resetText: 'in 2d',
        },
      },
    },
    { quota }
  );
  assert.ok(!alertHtml.includes('<script>'));
  assert.ok(alertHtml.includes('data-quota-failover-harness="opencode"'));
  assert.ok(alertHtml.includes('data-quota-retry="true"'));

  // Composer pre-send banner shows for exhausted agy, hidden for healthy opencode
  const bannerAgy = renderComposerQuotaBannerHtml('agy', { quota });
  assert.ok(bannerAgy.includes('Failover to OpenCode'));
  assert.equal(renderComposerQuotaBannerHtml('opencode', { quota }), '');

  // Full dashboard HTML renders quota cards, daily chart, and failover button
  const usageSummary = aggregateUsageSessions([
    {
      project_slug: 'handoff',
      harness: 'agy',
      model: 'pro',
      status: 'completed',
      total_tokens: 4200,
      duration_ms: 9000,
      finished_at: new Date().toISOString(),
    },
  ]);
  const dashHtml = renderQuotaDashboardHtml({
    quota,
    usageSummary,
    projects: [{ slug: 'handoff', name: 'Handoff', color: '#6366f1' }],
    rangeDays: 7,
  });
  assert.ok(dashHtml.includes('Live Harness Quotas'));
  assert.ok(dashHtml.includes('Degraded'));
  assert.ok(!dashHtml.includes('◌ Unknown'));
  assert.ok(dashHtml.includes('Failover Default'));
  assert.ok(dashHtml.includes('usage-bar-chart'));
  assert.ok(dashHtml.includes('4.2k'));
});

test('recommendFailoverHarnesses ranks healthy harnesses ahead of rate-limited ones and excludes exhausted', () => {
  const ordered = recommendFailoverHarnesses(
    [
      { harness: 'agy', name: 'AGY', installed: true, authenticated: true, status: 'exhausted', models: [] },
      { harness: 'gemini', name: 'Gemini', installed: true, authenticated: true, status: 'rate_limited', models: [] },
      { harness: 'opencode', name: 'OpenCode', installed: true, authenticated: true, status: 'ok', models: [{ id: 'google/gemini-2.5-pro', isDefault: true }] },
    ],
    'agy'
  );
  assert.equal(ordered.length, 2);
  assert.equal(ordered[0].harness, 'opencode');
  assert.equal(ordered[1].harness, 'gemini');
});

test('parseAgyUsageOutput & UI dashboard handle real agy usage --json (command.data.groups 5h/weekly) and text table output', () => {
  const fixedNow = new Date('2026-12-14T18:09:00.000Z');
  const realJsonStdout = JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response:
      'Gemini Models\tWeekly Limit Remaining\t94%\t2026-12-21T16:30:45Z\n' +
      'Gemini Models\tFive Hour Limit Remaining\t78%\t2026-12-14T21:30:45Z\n' +
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t\n' +
      'Claude and GPT models\tFive Hour Limit Remaining\t100%\t\n',
    duration_seconds: 0,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                description: 'You have used some of your weekly limit, it will fully refresh in 6 days, 22 hours.',
                window: 'weekly',
                remaining_fraction: 0.9445109367370605,
                reset_time: '2026-12-21T16:30:45Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                description: 'You have used some of your 5-hour limit, it will fully refresh in 3 hours, 21 minutes.',
                window: '5h',
                remaining_fraction: 0.7780437469482422,
                reset_time: '2026-12-14T21:30:45Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
            buckets: [
              { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
              { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });

  const parsed = parseAgyUsageOutput(realJsonStdout, '', { now: fixedNow });
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.buckets.length, 4);

  const geminiWeekly = parsed.buckets.find((b) => b.id === 'gemini-weekly');
  const gemini5h = parsed.buckets.find((b) => b.id === 'gemini-5h');
  const claude5h = parsed.buckets.find((b) => b.id === '3p-5h');
  assert.equal(geminiWeekly.group, 'Gemini Models');
  assert.equal(geminiWeekly.window, 'weekly');
  assert.equal(geminiWeekly.percentRemaining, 94.5);
  assert.equal(geminiWeekly.resetAt, '2026-12-21T16:30:45.000Z');
  assert.match(geminiWeekly.resetText, /in 6d 22h/);

  assert.equal(gemini5h.group, 'Gemini Models');
  assert.equal(gemini5h.window, '5h');
  assert.equal(gemini5h.percentRemaining, 77.8);
  assert.equal(gemini5h.resetAt, '2026-12-14T21:30:45.000Z');
  assert.match(gemini5h.resetText, /in 3h 21m/);

  assert.equal(claude5h.group, 'Claude and GPT models');
  assert.equal(claude5h.percentRemaining, 100);
  assert.match(parsed.summary, /5h left/);
  assert.match(parsed.summary, /weekly left/);

  // Real tabular text output fallback
  const realTextStdout =
    '\r⠋ Fetching usage...\rQuota:\n' +
    'Gemini Models          Weekly Limit Remaining     94%   2026-12-21 16:30 UTC\n' +
    'Gemini Models          Five Hour Limit Remaining  78%   2026-12-14 21:30 UTC\n' +
    'Claude and GPT models  Weekly Limit Remaining     100%  \n' +
    'Claude and GPT models  Five Hour Limit Remaining  100%  \n';
  const parsedText = parseAgyUsageOutput(realTextStdout, '', { now: fixedNow });
  assert.equal(parsedText.buckets.length, 4);
  assert.equal(parsedText.buckets[0].group, 'Gemini Models');
  assert.equal(parsedText.buckets[0].window, 'weekly');
  assert.equal(parsedText.buckets[0].percentRemaining, 94);
  assert.equal(parsedText.buckets[0].resetAt, '2026-12-21T16:30:00.000Z');
  assert.equal(parsedText.buckets[1].window, '5h');
  assert.equal(parsedText.buckets[1].percentRemaining, 78);

  // Verify buildQuotaStatus preserves group/window/resetAt and UI renders separate 5h + Weekly bars
  const quota = buildQuotaStatus({
    defaultHarness: 'agy',
    now: fixedNow,
    runners: [
      {
        id: 'vps-1',
        is_online: true,
        capabilities: {
          quota: {
            checkedAt: fixedNow.toISOString(),
            harnesses: { agy: parsed },
          },
        },
      },
    ],
  });
  assert.equal(quota.byHarness.agy.buckets.length, 4);
  assert.equal(quota.byHarness.agy.buckets[0].group, 'Gemini Models');

  const html = renderQuotaDashboardHtml({ quota, usageSummary: null, projects: [] });
  assert.ok(html.includes('Gemini Models'));
  assert.ok(html.includes('Claude and GPT models'));
  assert.ok(html.includes('5-Hour Quota'));
  assert.ok(html.includes('Weekly Quota'));
  assert.ok(html.includes('77.8% remaining'));
  assert.ok(html.includes('94.5% remaining'));
  assert.ok(html.includes('Resets in 3h 21m'));
  assert.ok(html.includes('Resets in 6d 22h'));
});
