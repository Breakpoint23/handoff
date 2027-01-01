import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import { DbStore } from '../src/core/db-store.js';
import { hashPassword } from '../src/core/auth.js';
import {
  QA_BUG_REPORT_SURFACES,
  QA_BUG_TICKET_DISPATCH_ACTIONS,
  normalizeQaBugReportSurface,
  inferQaFindingSurface,
  normalizeSuggestedPriority,
  normalizeQaBugReportFields,
  formatQaFindingBugTicketBody,
  buildQaFindingTicketSpec,
} from '../src/core/qa/bug-report.js';
import {
  buildStageQaPrompt,
  buildBugHuntPrompt,
  parseQaVerdict,
} from '../src/core/qa/prompts.js';
import {
  serializeQaFindingTelemetry,
  computeQaFindingFingerprint,
  normalizeQaTelemetryPayload,
} from '../src/core/qa/workbench.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SAMPLE_STRUCTURED_FINDING = {
  id: '11111111-1111-4111-8111-111111111111',
  run_id: '22222222-2222-4222-8222-222222222222',
  last_seen_run_id: '33333333-3333-4333-8333-333333333333',
  occurrence_count: 3,
  tier: 'blocker',
  title: 'POST /api/login returns HTTP 500 on empty password',
  summary: 'Submitting a login payload with an empty password crashes the auth handler with an unhandled exception.',
  expected: 'POST /api/login validates password presence and returns HTTP 400 with an error JSON body.',
  actual: 'Server responds with HTTP 500 and logs TypeError: Cannot read properties of undefined.',
  impact: 'Triggers uncaught 500 alerts and breaks client login validation UX.',
  surface: 'api',
  suggested_priority: 'critical',
  tool: 'qa_http_probe',
  route: '/api/login',
  module_id: 'auth',
  feature_id: 'login',
  node_id: 'auth/login/empty-password',
  evidence: 'qa_http_probe POST /api/login {"username":"admin","password":""} -> 500 Internal Server Error',
  repro: '1. POST /api/login with {"username":"admin","password":""}\n2. Observe HTTP 500 response',
};

test('FEAT-107: bug-report.js is Docker-safe and normalizes ISO 29119-3 / Bettenburg defect fields cleanly', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src/core/qa/bug-report.js'), 'utf8');
  assert.doesNotMatch(src, /from\s+['"](?:node:)?(?:fs|child_process)['"]/);
  assert.doesNotMatch(src, /functionality-tree\.js/);
  assert.deepEqual(QA_BUG_REPORT_SURFACES, ['ui', 'api', 'cli', 'mcp', 'engine', 'security']);
  assert.deepEqual(QA_BUG_TICKET_DISPATCH_ACTIONS, ['orchestrate', 'plan']);

  // Surface normalization & aliases
  assert.equal(normalizeQaBugReportSurface('FRONTEND'), 'ui');
  assert.equal(normalizeQaBugReportSurface('browser'), 'ui');
  assert.equal(normalizeQaBugReportSurface('REST'), 'api');
  assert.equal(normalizeQaBugReportSurface('sse'), 'api');
  assert.equal(normalizeQaBugReportSurface('auth'), 'security');
  assert.equal(normalizeQaBugReportSurface('custom surface!'), 'custom-surface');
  assert.equal(normalizeQaBugReportSurface(''), '');
  assert.equal(normalizeQaBugReportSurface(null), '');

  // Legacy surface inference
  assert.equal(inferQaFindingSurface({ surface: 'cli', tool: 'qa_browser_snapshot' }), 'cli');
  assert.equal(inferQaFindingSurface({ tool: 'qa_browser_snapshot' }), 'ui');
  assert.equal(inferQaFindingSurface({ tool: 'qa_mcp_probe' }), 'mcp');
  assert.equal(inferQaFindingSurface({ tool: 'qa_http_fuzz' }), 'api');
  assert.equal(inferQaFindingSurface({ tool: 'qa_sandbox_logs' }), 'engine');
  assert.equal(inferQaFindingSurface({ route: '/api/items' }), 'api');
  assert.equal(inferQaFindingSurface({ route: '/settings' }), 'ui');
  assert.equal(inferQaFindingSurface({}), '');

  // Suggested priority normalization
  assert.equal(normalizeSuggestedPriority('HIGH'), 'high');
  assert.equal(normalizeSuggestedPriority('critical'), 'critical');
  assert.equal(normalizeSuggestedPriority('urgent'), '');
  assert.equal(normalizeSuggestedPriority(42), '');

  // Structured fields keep missing values empty (no synthetic clobbering)
  const legacyNorm = normalizeQaBugReportFields({
    title: 'Legacy issue',
    tool: 'qa_http_probe',
    route: '/api/items',
    evidence: '500 on GET /api/items',
  });
  assert.equal(legacyNorm.summary, '');
  assert.equal(legacyNorm.expected, '');
  assert.equal(legacyNorm.actual, '');
  assert.equal(legacyNorm.impact, '');
  assert.equal(legacyNorm.surface, '');
  assert.equal(legacyNorm.suggestedPriority, '');
  assert.equal(legacyNorm.occurrenceCount, 1);

  // Canonical formatting for full structured finding
  const structuredBody = formatQaFindingBugTicketBody(SAMPLE_STRUCTURED_FINDING, {
    note: 'Reproduced on staging too.',
  });
  assert.match(structuredBody, /^## Bug Explanation & Impact/m);
  assert.match(structuredBody, /Submitting a login payload with an empty password/);
  assert.match(structuredBody, /\*\*Impact:\*\* Triggers uncaught 500 alerts/);
  assert.match(structuredBody, /## Expected vs\. Actual/);
  assert.match(structuredBody, /- \*\*Expected:\*\* POST \/api\/login validates password presence/);
  assert.match(structuredBody, /- \*\*Actual:\*\* Server responds with HTTP 500/);
  assert.match(structuredBody, /## Reproduction Steps/);
  assert.match(structuredBody, /## Verified Tool Evidence/);
  assert.match(structuredBody, /## QA Context/);
  assert.match(structuredBody, /- \*\*Surface:\*\* `api`/);
  assert.match(structuredBody, /- \*\*Occurrences:\*\* 3/);
  assert.match(structuredBody, /- \*\*Last Seen Run ID:\*\* `33333333-3333-4333-8333-333333333333`/);
  assert.match(structuredBody, /## Triage Note\nReproduced on staging too\./);

  // Graceful fallback for legacy findings with blank structured columns
  const legacyBody = formatQaFindingBugTicketBody({
    id: '44444444-4444-4444-8444-444444444444',
    tier: 'inconvenience',
    title: 'Button wraps awkwardly on narrow viewport',
    tool: 'qa_browser_snapshot',
    route: '/dashboard',
    evidence: 'qa_browser_snapshot reported horizontal overflow 42px',
  });
  assert.match(legacyBody, /## Bug Explanation & Impact\nButton wraps awkwardly on narrow viewport/);
  assert.match(legacyBody, /Non-blocking UX or usability friction\./);
  assert.match(legacyBody, /- \*\*Surface:\*\* `ui`/);
  assert.match(legacyBody, /- \*\*Actual:\*\* qa_browser_snapshot reported horizontal overflow 42px/);
  assert.match(legacyBody, /- \*\*Occurrences:\*\* 1/);
  assert.doesNotMatch(legacyBody, /## Triage Note/);
});

test('FEAT-107: buildQaFindingTicketSpec validates overrides fail-closed and applies canonical defaults', () => {
  const defaultSpec = buildQaFindingTicketSpec(SAMPLE_STRUCTURED_FINDING);
  assert.equal(defaultSpec.type, 'bug');
  assert.equal(defaultSpec.status, 'todo');
  assert.equal(defaultSpec.title, SAMPLE_STRUCTURED_FINDING.title);
  assert.equal(defaultSpec.priority, 'critical'); // honors suggested_priority
  assert.deepEqual(defaultSpec.labels, ['qa', 'bug-hunt']);
  assert.equal(defaultSpec.dispatchNow, false);
  assert.equal(defaultSpec.dispatchAction, 'orchestrate');

  const overrideSpec = buildQaFindingTicketSpec(SAMPLE_STRUCTURED_FINDING, {
    title: '  Harden POST /api/login empty password validation  ',
    priority: 'HIGH',
    labels: ['qa', 'auth', 'qa', ' security '],
    note: 'Assign to backend sprint',
    dispatchNow: true,
    dispatchAction: 'plan',
  });
  assert.equal(overrideSpec.title, 'Harden POST /api/login empty password validation');
  assert.equal(overrideSpec.priority, 'high');
  assert.deepEqual(overrideSpec.labels, ['qa', 'auth', 'security']);
  assert.equal(overrideSpec.note, 'Assign to backend sprint');
  assert.equal(overrideSpec.dispatchNow, true);
  assert.equal(overrideSpec.dispatchAction, 'plan');
  assert.match(overrideSpec.body, /## Triage Note\nAssign to backend sprint/);
  assert.match(overrideSpec.dispatchMessage, /^Plan a fix for QA finding/);

  // Comma-separated string labels work too
  const csvSpec = buildQaFindingTicketSpec(SAMPLE_STRUCTURED_FINDING, {
    labels: 'qa, p1, qa',
  });
  assert.deepEqual(csvSpec.labels, ['qa', 'p1']);

  // Fail-closed 400 checks
  for (const [label, badOverrides] of [
    ['invalid priority', { priority: 'urgent' }],
    ['non-string priority', { priority: 1 }],
    ['invalid dispatchAction', { dispatchAction: 'merge' }],
    ['non-boolean dispatchNow', { dispatchNow: 'yes' }],
    ['non-string title', { title: 123 }],
    ['oversized title', { title: 'a'.repeat(301) }],
    ['non-string note', { note: { text: 'bad' } }],
    ['oversized note', { note: 'x'.repeat(1001) }],
    ['invalid labels type', { labels: 42 }],
    ['non-string label entry', { labels: ['qa', 99] }],
    ['too many labels', { labels: Array.from({ length: 21 }, (_, i) => `l${i}`) }],
  ]) {
    assert.throws(
      () => buildQaFindingTicketSpec(SAMPLE_STRUCTURED_FINDING, badOverrides),
      (err) => err && err.status === 400,
      `Expected HTTP 400 error for ${label}`
    );
  }
});

test('FEAT-107: prompts, parseQaVerdict, and workbench telemetry preserve structured fields and fingerprint stability', () => {
  const stagePrompt = buildStageQaPrompt({
    item: { id: 'FEAT-107', title: 'QA Bug Report', project: 'demo' },
    project: { slug: 'demo', name: 'Demo' },
    manifest: { surfaces: {}, plugins: ['http-probe'] },
    sandbox: { url: 'http://127.0.0.1:4111', adapter: 'node-http' },
  });
  const bugHuntPrompt = buildBugHuntPrompt({
    project: { slug: 'demo', name: 'Demo' },
    manifest: { surfaces: {}, plugins: ['http-probe'] },
    sandbox: { url: 'http://127.0.0.1:4111', adapter: 'node-http' },
  });
  for (const p of [stagePrompt, bugHuntPrompt]) {
    for (const field of ['summary', 'expected', 'actual', 'impact', 'surface', 'suggestedPriority']) {
      assert.ok(p.includes(`"${field}"`), `Expected prompt to document "${field}"`);
    }
  }

  const verdictOutput = [
    'Verified live sandbox.',
    '```qa-verdict',
    JSON.stringify({
      verdict: 'FAIL',
      summary: 'Empty password triggers 500.',
      findings: [
        {
          title: 'Login crashes on empty password',
          tier: 'blocker',
          summary: 'Empty password throws unhandled error in login route.',
          expected: 'HTTP 400 validation error',
          actual: 'HTTP 500 crash',
          impact: 'Breaks login error handling',
          surface: 'HTTP',
          suggestedPriority: 'CRITICAL',
          tool: 'qa_http_probe',
          route: '/api/login',
          moduleId: 'auth',
          featureId: 'login',
          nodeId: 'auth/login/empty-password',
          evidence: 'qa_http_probe POST /api/login returned 500',
          repro: 'POST /api/login with empty password',
        },
        {
          title: 'Unobserved tool hallucination',
          tier: 'blocker',
          summary: 'Should be silenced by Proof-or-Silence.',
          tool: 'qa_browser_snapshot',
          route: '/login',
          evidence: 'qa_browser_snapshot saw error',
        },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseQaVerdict(verdictOutput, {
    observedQaTools: ['qa_http_probe'],
  });
  assert.equal(parsed.verdict, 'FAIL');
  assert.equal(parsed.blockers.length, 1);
  assert.equal(parsed.silenced.length, 1);

  const f = parsed.blockers[0].finding;
  assert.equal(f.summary, 'Empty password throws unhandled error in login route.');
  assert.equal(f.expected, 'HTTP 400 validation error');
  assert.equal(f.actual, 'HTTP 500 crash');
  assert.equal(f.impact, 'Breaks login error handling');
  assert.equal(f.surface, 'api');
  assert.equal(f.suggestedPriority, 'critical');

  // Telemetry serialization & normalization preserve all structured fields
  const serialized = serializeQaFindingTelemetry(parsed.blockers[0]);
  const telemetry = normalizeQaTelemetryPayload({
    qaMode: 'stage_qa',
    qaVerdict: 'FAIL',
    qaBlockers: [serialized],
  });
  assert.equal(telemetry.mode, 'stage_qa');
  assert.equal(telemetry.findings.length, 1);
  assert.equal(telemetry.findings[0].summary, f.summary);
  assert.equal(telemetry.findings[0].expected, f.expected);
  assert.equal(telemetry.findings[0].actual, f.actual);
  assert.equal(telemetry.findings[0].impact, f.impact);
  assert.equal(telemetry.findings[0].surface, 'api');
  assert.equal(telemetry.findings[0].suggestedPriority, 'critical');

  // Fingerprint stability between legacy and structured findings
  const fpLegacy = computeQaFindingFingerprint('demo', {
    tier: 'blocker',
    moduleId: 'auth',
    featureId: 'login',
    nodeId: 'auth/login/empty-password',
    route: '/api/login',
    tool: 'qa_http_probe',
    title: 'Login crashes on empty password',
  });
  const fpStructured = computeQaFindingFingerprint('demo', telemetry.findings[0]);
  assert.equal(fpStructured, fpLegacy);
});

test('FEAT-107: MemoryDbStore deduplication tracks occurrence_count, last_seen_run_id, non-empty refresh, status preservation, and idempotent create_ticket + dispatchNow', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'alpha', name: 'Alpha', defaultBranch: 'main' });

  // Run 1: structured finding inserted
  const run1 = await store.recordQaRunFromSession({
    session: { id: 'sess-1', project: 'alpha', item_id: 'QA-ALPHA', status: 'completed' },
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'FAIL',
      qaBlockers: [
        {
          title: 'Checkout crashes on empty cart',
          summary: 'Submitting checkout with 0 items returns 500.',
          expected: 'HTTP 400 with empty-cart message.',
          actual: 'HTTP 500 crash.',
          impact: 'Customers see unhandled error page.',
          surface: 'api',
          suggestedPriority: 'critical',
          tool: 'qa_http_probe',
          route: '/api/checkout',
          moduleId: 'billing',
          evidence: 'POST /api/checkout {} -> 500',
          repro: 'POST /api/checkout {}',
        },
      ],
      qaInconveniences: [
        {
          title: 'Footer overlaps toast',
          summary: 'Toast clipped at 375px.',
          surface: 'ui',
          tool: 'qa_browser_snapshot',
          route: '/checkout',
          evidence: 'qa_browser_snapshot overlap detected',
        },
        {
          title: 'Expected rate limit header',
          tool: 'qa_http_probe',
          route: '/api/checkout',
          evidence: '429 observed',
        },
      ],
    },
  });
  assert.equal(run1.findings.length, 3);
  const blocker1 = run1.findings.find((f) => f.tier === 'blocker');
  const dismissedTarget = run1.findings.find((f) => f.title === 'Footer overlaps toast');
  const intendedTarget = run1.findings.find((f) => f.title === 'Expected rate limit header');
  assert.equal(blocker1.occurrence_count, 1);
  assert.equal(blocker1.last_seen_run_id, run1.run.id);
  assert.equal(blocker1.summary, 'Submitting checkout with 0 items returns 500.');
  assert.equal(blocker1.suggested_priority, 'critical');

  // Triage: dismiss one, mark_intended_behavior on second, reverify blocker first
  await store.triageQaFinding('alpha', dismissedTarget.id, { action: 'dismiss' });
  await store.triageQaFinding('alpha', intendedTarget.id, { action: 'mark_intended_behavior' });
  await store.triageQaFinding('alpha', blocker1.id, { action: 'reverify' });

  // Run 2: repeat sweep with sparser legacy payload (empty structured fields must NOT clobber rich values)
  const run2 = await store.recordQaRunFromSession({
    session: { id: 'sess-2', project: 'alpha', item_id: 'QA-ALPHA', status: 'completed' },
    orchestration: {
      qaMode: 'stage_qa',
      qaVerdict: 'FAIL',
      qaBlockers: [
        {
          title: 'Checkout crashes on empty cart',
          tool: 'qa_http_probe',
          route: '/api/checkout',
          moduleId: 'billing',
          evidence: 'POST /api/checkout {} -> 500 (run 2)',
        },
      ],
      qaInconveniences: [
        {
          title: 'Footer overlaps toast',
          tool: 'qa_browser_snapshot',
          route: '/checkout',
          evidence: 'still overlapping',
        },
        {
          title: 'Expected rate limit header',
          tool: 'qa_http_probe',
          route: '/api/checkout',
          evidence: 'still 429',
        },
      ],
    },
  });
  const afterRun2 = new Map((await store.listQaFindings('alpha')).map((f) => [f.id, f]));
  const b2 = afterRun2.get(blocker1.id);
  assert.equal(b2.occurrence_count, 2);
  assert.equal(b2.last_seen_run_id, run2.run.id);
  assert.equal(b2.status, 'open', 'reverify_requested must transition back to open on repeat finding');
  assert.equal(b2.summary, 'Submitting checkout with 0 items returns 500.', 'empty summary must not clobber existing');
  assert.equal(b2.expected, 'HTTP 400 with empty-cart message.');
  assert.equal(b2.suggested_priority, 'critical');
  assert.equal(b2.evidence, 'POST /api/checkout {} -> 500 (run 2)', 'non-empty evidence updates');

  // dismissed and intended_behavior MUST NOT revert to open
  assert.equal(afterRun2.get(dismissedTarget.id).status, 'dismissed');
  assert.equal(afterRun2.get(dismissedTarget.id).occurrence_count, 2);
  assert.equal(afterRun2.get(intendedTarget.id).status, 'intended_behavior');
  assert.equal(afterRun2.get(intendedTarget.id).occurrence_count, 2);

  // Create ticket with overrides + dispatchNow: true (plan)
  const triaged1 = await store.triageQaFinding('alpha', blocker1.id, {
    action: 'create_ticket',
    title: 'Fix empty-cart checkout 500',
    priority: 'high',
    labels: ['qa', 'checkout'],
    note: 'Verified twice in sandbox',
    dispatchNow: true,
    dispatchAction: 'plan',
    author: 'operator',
  });
  assert.equal(triaged1.finding.status, 'ticket_created');
  assert.ok(triaged1.item);
  assert.equal(triaged1.item.id, triaged1.finding.linked_item_id);
  assert.equal(triaged1.item.title, 'Fix empty-cart checkout 500');
  assert.equal(triaged1.item.priority, 'high');
  assert.deepEqual(triaged1.item.labels, ['qa', 'checkout']);
  assert.match(triaged1.item.body, /## Bug Explanation & Impact/);
  assert.match(triaged1.item.body, /- \*\*Occurrences:\*\* 2/);
  assert.match(triaged1.item.body, /## Triage Note\nVerified twice in sandbox/);
  assert.ok(triaged1.session, 'dispatchNow: true must enqueue a session');
  assert.equal(triaged1.session.action, 'plan');
  assert.equal(triaged1.session.metadata.qa_finding_id, blocker1.id);

  const itemsCountBeforeRepeat = (await store.listItems({ project: 'alpha' })).length;
  const sessionsBeforeRepeat = Array.from(store.sessions.values()).filter(
    (s) => s.item_id === triaged1.item.id
  ).length;

  // Repeat create_ticket with dispatchNow: true MUST be strictly idempotent (no duplicate item or session)
  const triaged2 = await store.triageQaFinding('alpha', blocker1.id, {
    action: 'create_ticket',
    title: 'Should not create second ticket',
    dispatchNow: true,
    dispatchAction: 'orchestrate',
  });
  assert.equal(triaged2.item.id, triaged1.item.id);
  assert.equal(triaged2.session, null, 'Idempotent repeat must NOT double-dispatch');
  assert.equal((await store.listItems({ project: 'alpha' })).length, itemsCountBeforeRepeat);
  assert.equal(
    Array.from(store.sessions.values()).filter((s) => s.item_id === triaged1.item.id).length,
    sessionsBeforeRepeat
  );

  // Run 3: repeat sweep MUST NOT revert ticket_created or overwrite linked_item_id
  const run3 = await store.recordQaRunFromSession({
    session: { id: 'sess-3', project: 'alpha', item_id: 'QA-ALPHA', status: 'completed' },
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'FAIL',
      qaBlockers: [
        {
          title: 'Checkout crashes on empty cart',
          tool: 'qa_http_probe',
          route: '/api/checkout',
          moduleId: 'billing',
          evidence: 'POST /api/checkout {} -> 500 (run 3)',
        },
      ],
    },
  });
  const b3 = (await store.listQaFindings('alpha')).find((f) => f.id === blocker1.id);
  assert.equal(b3.status, 'ticket_created');
  assert.equal(b3.linked_item_id, triaged1.item.id);
  assert.equal(b3.occurrence_count, 3);
  assert.equal(b3.last_seen_run_id, run3.run.id);

  // Legacy applyQaTreeChange({ createProposalOnly: true }) never writes to AGENT-ALPHA
  const agentMsgsBefore = (await store.listMessages('AGENT-ALPHA')).length;
  const treeProp = await store.applyQaTreeChange('alpha', {
    mode: 'bootstrap',
    createProposalOnly: true,
  });
  assert.equal(treeProp.mode, 'proposal');
  assert.equal(treeProp.proposal.item_id, null);
  assert.equal(treeProp.message, null);
  assert.equal((await store.listMessages('AGENT-ALPHA')).length, agentMsgsBefore);
});

test('FEAT-107: DbStore SQL contract verifies structured upsert, FOR UPDATE idempotent create_ticket, and AGENT-free tree proposal', async () => {
  const executed = [];
  const findingUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const runUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let findingLinkedItemId = null;

  const fakeClient = {
    async query(sql, params = []) {
      const norm = sql.replace(/\s+/g, ' ').trim();
      executed.push({ sql: norm, params });
      if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('SELECT slug, default_branch FROM projects') || norm.startsWith('SELECT * FROM projects WHERE slug = $1')) {
        return { rows: [{ slug: 'alpha', name: 'Alpha', default_branch: 'main' }], rowCount: 1 };
      }
      if (norm.startsWith('INSERT INTO qa_runs')) {
        return {
          rows: [{
            id: runUuid,
            project_slug: 'alpha',
            mode: 'bug_hunt',
            verdict: 'FAIL',
            created_at: new Date(),
            completed_at: new Date(),
          }],
          rowCount: 1,
        };
      }
      if (norm.startsWith('INSERT INTO qa_findings')) {
        return {
          rows: [{
            id: findingUuid,
            run_id: runUuid,
            last_seen_run_id: runUuid,
            occurrence_count: 2,
            project_slug: 'alpha',
            fingerprint: params[3],
            tier: params[4],
            status: 'open',
            module_id: params[5],
            feature_id: params[6],
            node_id: params[7],
            title: params[8],
            tool: params[9],
            route: params[10],
            evidence: params[11],
            repro: params[12],
            summary: params[13],
            expected: params[14],
            actual: params[15],
            impact: params[16],
            surface: params[17],
            suggested_priority: params[18],
            linked_item_id: findingLinkedItemId,
            triage_note: '',
            created_at: new Date(),
            updated_at: new Date(),
          }],
          rowCount: 1,
        };
      }
      if (norm.startsWith('SELECT * FROM qa_project_state')) {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('INSERT INTO qa_project_state')) {
        return {
          rows: [{ project_slug: 'alpha', default_branch: 'main', updated_at: new Date() }],
          rowCount: 1,
        };
      }
      if (norm.startsWith('SELECT * FROM qa_findings WHERE id = $1 AND project_slug = $2 FOR UPDATE')) {
        return {
          rows: [{
            id: findingUuid,
            run_id: runUuid,
            last_seen_run_id: runUuid,
            occurrence_count: 2,
            project_slug: 'alpha',
            fingerprint: 'fp-1',
            tier: 'blocker',
            status: findingLinkedItemId ? 'ticket_created' : 'open',
            module_id: 'auth',
            feature_id: 'login',
            node_id: 'auth/login/empty',
            title: 'Empty password crash',
            summary: 'Crashes on empty password',
            expected: '400',
            actual: '500',
            impact: 'High',
            surface: 'api',
            suggested_priority: 'critical',
            tool: 'qa_http_probe',
            route: '/api/login',
            evidence: '500 status',
            repro: 'POST /api/login',
            linked_item_id: findingLinkedItemId,
            triage_note: '',
            created_at: new Date(),
            updated_at: new Date(),
          }],
          rowCount: 1,
        };
      }
      if (norm.startsWith('UPDATE qa_findings SET status = $2')) {
        findingLinkedItemId = params[2];
        return {
          rows: [{
            id: findingUuid,
            run_id: runUuid,
            last_seen_run_id: runUuid,
            occurrence_count: 2,
            project_slug: 'alpha',
            fingerprint: 'fp-1',
            tier: 'blocker',
            status: params[1],
            title: 'Empty password crash',
            summary: 'Crashes on empty password',
            expected: '400',
            actual: '500',
            impact: 'High',
            surface: 'api',
            suggested_priority: 'critical',
            linked_item_id: params[2],
            triage_note: params[3],
            created_at: new Date(),
            updated_at: new Date(),
          }],
          rowCount: 1,
        };
      }
      if (norm.startsWith('INSERT INTO proposals')) {
        return {
          rows: [{
            id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            item_id: params[1],
            session_id: null,
            message_id: params[3],
            mode: 'create',
            title: params[5],
            summary: params[6],
            author: params[7],
            payload: JSON.parse(params[8]),
            status: 'pending',
            decision_note: '',
            created_at: new Date(),
            resolved_at: null,
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };

  const db = new DbStore({ connect: async () => fakeClient, query: fakeClient.query });

  // 1. Structured upsert SQL contract
  const recorded = await db.recordQaRunFromSession({
    session: { id: 's-1', project: 'alpha', status: 'completed' },
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'FAIL',
      qaBlockers: [SAMPLE_STRUCTURED_FINDING],
    },
  });
  assert.equal(recorded.findings[0].occurrence_count, 2);
  assert.equal(recorded.findings[0].last_seen_run_id, runUuid);
  const findingUpsert = executed.find((q) => q.sql.startsWith('INSERT INTO qa_findings'));
  assert.ok(findingUpsert, 'Expected INSERT INTO qa_findings query');
  assert.match(findingUpsert.sql, /last_seen_run_id = EXCLUDED\.run_id/);
  assert.match(findingUpsert.sql, /occurrence_count = qa_findings\.occurrence_count \+ 1/);
  assert.match(findingUpsert.sql, /summary = CASE WHEN EXCLUDED\.summary <> '' THEN EXCLUDED\.summary ELSE qa_findings\.summary END/);
  assert.match(findingUpsert.sql, /WHEN qa_findings\.status IN \('reverify_requested', 'resolved'\) THEN 'open'/);
  assert.doesNotMatch(findingUpsert.sql, /linked_item_id\s*=/);

  // 2. FOR UPDATE idempotent create_ticket + dispatchNow
  let createCalls = 0;
  let enqueueCalls = 0;
  db.createItem = async (data) => {
    createCalls += 1;
    return { id: 'BUG-001', ...data };
  };
  db.getItem = async (id) => (id === 'BUG-001' ? { id: 'BUG-001', title: 'Empty password crash' } : null);
  db._enqueueSessionWithClient = async (_client, opts) => {
    enqueueCalls += 1;
    return {
      item: { id: opts.itemId, title: 'Empty password crash' },
      session: { id: 'sess-99', item_id: opts.itemId, action: opts.action, metadata: opts.metadata },
      message: { id: 10, item_id: opts.itemId, content: opts.message },
    };
  };

  executed.length = 0;
  const t1 = await db.triageQaFinding('alpha', findingUuid, {
    action: 'create_ticket',
    dispatchNow: true,
    dispatchAction: 'orchestrate',
  });
  assert.equal(createCalls, 1);
  assert.equal(enqueueCalls, 1);
  assert.equal(t1.item.id, 'BUG-001');
  assert.equal(t1.session.action, 'orchestrate');
  assert.ok(executed.some((q) => q.sql.includes('FROM qa_findings WHERE id = $1 AND project_slug = $2 FOR UPDATE')));

  // Second call is strictly idempotent (no duplicate item, no duplicate session)
  const t2 = await db.triageQaFinding('alpha', findingUuid, {
    action: 'create_ticket',
    dispatchNow: true,
    dispatchAction: 'plan',
  });
  assert.equal(createCalls, 1);
  assert.equal(enqueueCalls, 1);
  assert.equal(t2.item.id, 'BUG-001');
  assert.equal(t2.session, null);

  // 3. applyQaTreeChange({ createProposalOnly: true }) never touches AGENT-ALPHA
  executed.length = 0;
  const propRes = await db.applyQaTreeChange('alpha', {
    mode: 'bootstrap',
    createProposalOnly: true,
  });
  assert.equal(propRes.mode, 'proposal');
  assert.equal(propRes.proposal.item_id, null);
  assert.equal(propRes.message, null);
  assert.ok(!executed.some((q) => q.sql.startsWith('INSERT INTO messages')), 'Must not post chat message to AGENT-ALPHA');
  assert.ok(!executed.some((q) => q.params.includes('AGENT-ALPHA')), 'Must never reference AGENT-ALPHA');
});

test('FEAT-107 HTTP API: GET /qa returns qaAgentItemId + isolated qaMessages, and POST /triage validates overrides & idempotent dispatchNow', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'demo', name: 'Demo App', defaultBranch: 'main' });

  // Post distinct messages to QA-DEMO and AGENT-DEMO to prove isolation
  await store.addMessage({
    itemId: 'QA-DEMO',
    senderType: 'agent',
    senderName: 'qa-agent',
    content: 'QA sweep complete: 1 blocker found.',
  });
  await store.addMessage({
    itemId: 'AGENT-DEMO',
    senderType: 'agent',
    senderName: 'project-agent',
    content: 'Private Project Advisor planning message.',
  });

  const recorded = await store.recordQaRunFromSession({
    session: { id: 'sess-http-1', project: 'demo', item_id: 'QA-DEMO', status: 'completed' },
    orchestration: {
      qaMode: 'bug_hunt',
      qaVerdict: 'FAIL',
      qaBlockers: [
        {
          title: 'Settings save returns 500',
          summary: 'Saving settings without theme crashes handler.',
          expected: 'HTTP 200 with updated settings.',
          actual: 'HTTP 500 crash.',
          impact: 'Users cannot persist settings.',
          surface: 'api',
          suggestedPriority: 'high',
          tool: 'qa_http_probe',
          route: '/api/settings',
          moduleId: 'settings',
          evidence: 'PUT /api/settings {} -> 500',
          repro: 'PUT /api/settings {}',
        },
      ],
    },
  });
  const findingId = recorded.findings[0].id;

  const passwordHash = hashPassword('secret-pass');
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'runner-secret-107',
    auth: {
      username: 'admin',
      passwordHash,
      sessionSecret: 'test-session-secret-107-0123456789abcdef',
      requireCsrfHeaders: false,
    },
    profile: 'standard',
    features: { qaPlugins: true },
  });

  try {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'secret-pass' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    // 1. GET /api/projects/demo/qa returns qaAgentItemId + isolated qaMessages
    const qaRes = await fetch(`${baseUrl}/api/projects/demo/qa`, {
      headers: { Cookie: cookie },
    });
    assert.equal(qaRes.status, 200);
    const qaData = await qaRes.json();
    assert.equal(qaData.qaAgentItemId, 'QA-DEMO');
    assert.equal(qaData.qaMessages.length, 1);
    assert.equal(qaData.qaMessages[0].item_id, 'QA-DEMO');
    assert.match(qaData.qaMessages[0].content, /QA sweep complete/);
    assert.ok(
      qaData.qaMessages.every((m) => m.item_id !== 'AGENT-DEMO'),
      'qaMessages must never leak AGENT-DEMO messages'
    );
    assert.equal(qaData.findings[0].summary, 'Saving settings without theme crashes handler.');
    assert.equal(qaData.findings[0].occurrence_count, 1);

    // 2. GET /api/projects/general/qa returns qaAgentItemId: null, qaMessages: []
    const genRes = await fetch(`${baseUrl}/api/projects/general/qa`, {
      headers: { Cookie: cookie },
    });
    assert.equal(genRes.status, 200);
    const genData = await genRes.json();
    assert.equal(genData.qaAgentItemId, null);
    assert.deepEqual(genData.qaMessages, []);

    // 3. Invalid overrides return HTTP 400
    for (const badBody of [
      { action: 'create_ticket', priority: 'urgent' },
      { action: 'create_ticket', dispatchAction: 'merge' },
      { action: 'create_ticket', dispatchNow: 'yes' },
      { action: 'create_ticket', labels: 123 },
    ]) {
      const badRes = await fetch(
        `${baseUrl}/api/projects/demo/qa/findings/${findingId}/triage`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify(badBody),
        }
      );
      assert.equal(badRes.status, 400, `Expected 400 for ${JSON.stringify(badBody)}`);
    }

    // 4. Valid create_ticket with overrides + dispatchNow: true
    const triageRes = await fetch(
      `${baseUrl}/api/projects/demo/qa/findings/${findingId}/triage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          action: 'create_ticket',
          title: 'Fix settings PUT 500 when theme omitted',
          priority: 'critical',
          labels: ['qa', 'settings', 'qa'],
          note: 'Triaged directly in QA tab',
          dispatchNow: true,
          dispatchAction: 'orchestrate',
        }),
      }
    );
    assert.equal(triageRes.status, 200);
    const triageData = await triageRes.json();
    assert.equal(triageData.ok, true);
    assert.equal(triageData.finding.status, 'ticket_created');
    assert.equal(triageData.item.title, 'Fix settings PUT 500 when theme omitted');
    assert.equal(triageData.item.priority, 'critical');
    assert.deepEqual(triageData.item.labels, ['qa', 'settings']);
    assert.match(triageData.item.body, /## Bug Explanation & Impact/);
    assert.match(triageData.item.body, /## Expected vs\. Actual/);
    assert.match(triageData.item.body, /## Triage Note\nTriaged directly in QA tab/);
    assert.ok(triageData.session);
    assert.equal(triageData.session.action, 'orchestrate');

    // 5. Repeated POST is idempotent (same item ID, no duplicate dispatch)
    const repeatRes = await fetch(
      `${baseUrl}/api/projects/demo/qa/findings/${findingId}/triage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          action: 'create_ticket',
          dispatchNow: true,
          dispatchAction: 'plan',
        }),
      }
    );
    assert.equal(repeatRes.status, 200);
    const repeatData = await repeatRes.json();
    assert.equal(repeatData.item.id, triageData.item.id);
    assert.equal(repeatData.session, null);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
