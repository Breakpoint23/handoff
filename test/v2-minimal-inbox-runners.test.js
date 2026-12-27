import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  defaultActionLabel,
  getItemLiveMeta,
  collectLiveNowEntries,
  renderLiveNowStripHtml,
  renderMinimalInboxRowHtml,
  renderBoardCardHtml,
  renderListLiveIndicatorHtml,
  createRunnersPanelState,
  toggleRunnerExpanded,
  hasAttentionProjectMapping,
  resolveRunnersAccordionOpen,
  toggleRunnersAccordion,
  getRunnerActiveCount,
  renderRunnerSummaryRowHtml,
  renderRunnersAccordionHtml,
} from '../public/js/modules/minimal-views.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const PROJ_MAP = new Map([
  ['general', { slug: 'general', name: 'General', color: '#6366f1' }],
  ['handoff', { slug: 'handoff', name: 'Handoff', color: '#10b981' }],
  ['web', { slug: 'web', name: 'Web App', color: '#f59e0b' }],
]);

test('Live Now strip stays hidden when idle and renders crisp single-row entries when sessions are active', () => {
  const idleItems = [
    { id: 'FEAT-001', project: 'handoff', title: 'Idle task', status: 'todo' },
  ];
  const idleAgents = [
    { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent' },
  ];

  const idleEntries = collectLiveNowEntries({
    items: idleItems,
    agents: idleAgents,
    activeProject: 'all',
    projMap: PROJ_MAP,
  });
  assert.equal(idleEntries.length, 0);
  assert.equal(renderLiveNowStripHtml(idleEntries), '');

  const activeItems = [
    {
      id: 'FEAT-026',
      project: 'handoff',
      title: 'UI Minimalism Phase 2',
      status: 'in_progress',
      updated_at: '2026-12-15T17:05:00Z',
      active_session: { id: 'sess-run', status: 'running', action: 'work', cancel_requested: false },
    },
    {
      id: 'BUG-009',
      project: 'web',
      title: 'Fix <script>alert(1)</script> modal',
      status: 'todo',
      updated_at: '2026-12-15T17:04:00Z',
      active_session: { id: 'sess-q', status: 'queued', action: 'plan', cancel_requested: true },
    },
    {
      id: 'FEAT-025',
      project: 'handoff',
      title: 'Pending approval plan',
      status: 'in_progress',
      pending_proposals_count: 1,
      updated_at: '2026-12-15T17:03:00Z',
    },
  ];
  const activeAgents = [
    {
      id: 'AGENT-WORKSPACE',
      project: 'general',
      type: 'agent',
      title: 'Workspace Agent',
      updated_at: '2026-12-15T17:06:00Z',
      active_session: { id: 'sess-ag', status: 'running', action: 'message' },
    },
  ];

  const entries = collectLiveNowEntries({
    items: activeItems,
    agents: activeAgents,
    activeProject: 'all',
    projMap: PROJ_MAP,
    getActivityTime: (r) => Date.parse(r.updated_at || 0),
  });

  // Priority order: waiting approval -> running (newest first) -> queued
  assert.deepEqual(
    entries.map((e) => e.id),
    ['FEAT-025', 'AGENT-WORKSPACE', 'FEAT-026', 'BUG-009']
  );

  // Project filter scopes Live Now entries cleanly
  const handoffOnly = collectLiveNowEntries({
    items: activeItems,
    agents: activeAgents,
    activeProject: 'handoff',
    projMap: PROJ_MAP,
  });
  assert.deepEqual(
    handoffOnly.map((e) => e.id),
    ['FEAT-025', 'FEAT-026']
  );

  const html = renderLiveNowStripHtml(entries);
  assert.ok(html.includes('id="inboxLiveNow"'));
  assert.ok(html.includes('Live Now'));
  assert.ok(html.includes('✦ Workspace Agent'));
  assert.ok(html.includes('Quick Work'));
  assert.ok(html.includes('Needs Approval'));
  assert.ok(html.includes('Queued'));
  assert.equal(defaultActionLabel('orchestrate'), 'Run Pipeline');
  assert.equal(defaultActionLabel('plan'), 'Plan First');
  assert.equal(defaultActionLabel('work'), 'Quick Work');
  assert.equal(defaultActionLabel('merge'), 'Merge (Manual)');
  assert.equal(defaultActionLabel('message'), 'Chat');
  assert.equal(defaultActionLabel('message', { isAgent: true }), 'Advisor');
  assert.equal(defaultActionLabel('work', { isAgent: true }), 'Hands-On');
  assert.ok(html.includes('data-open-item="FEAT-026"'));
  assert.ok(html.includes('data-cancel-session="sess-run"'));
  assert.ok(html.includes('Force Stop'));
  // Interactive role="button" sits on .live-now-main, never wrapping nested action buttons
  assert.ok(html.includes('class="live-now-main" data-inbox-item="FEAT-026" role="button" tabindex="0"'));
  assert.ok(!/class="live-now-row[^"]*"[^>]*role="button"/.test(html));
  // Waiting item without active session should have Open but no Stop button
  assert.ok(!html.includes('data-cancel-session=""'));
  // XSS escaped & strict CSP
  assert.ok(!html.includes('<script>'));
  assert.ok(!/\son[a-z]+\s*=/i.test(html));
});

test('Minimal 2-line Inbox rows keep default view clean and tuck secondary badges into hover tray', () => {
  const item = {
    id: 'FEAT-026',
    project: 'handoff',
    type: 'feature',
    status: 'in_progress',
    priority: 'high',
    title: 'Minimal Inbox Row',
    code_branch: 'feat/feat-026-minimal-inbox-runners',
    messages_count: 5,
    labels: ['ui', 'phase-2', 'extra'],
    last_message: {
      sender_name: 'agent:agy',
      content: '**Updated** the layout with `minimal-views.js`',
      created_at: '2026-12-15T17:00:00Z',
    },
  };

  const html = renderMinimalInboxRowHtml(item, {
    projMap: PROJ_MAP,
    activeProject: 'all',
    formatRelative: () => '2m ago',
    formatStatusLabel: () => 'In Progress',
  });

  assert.ok(html.includes('inbox-row-line1'));
  assert.ok(html.includes('inbox-row-line2'));
  assert.ok(html.includes('FEAT-026'));
  assert.ok(html.includes('Minimal Inbox Row'));
  assert.ok(html.includes('2m ago'));
  assert.ok(html.includes('agent:agy: Updated the layout with minimal-views.js'));
  assert.ok(html.includes('inbox-row-project'));
  assert.ok(html.includes('inbox-row-project-name'));
  assert.ok(html.includes('inbox-row-hover-meta'));
  assert.ok(html.includes('feat/feat-026-minimal-inbox-runners'));
  assert.ok(html.includes('💬 5'));
  // Caps hover labels to 2
  assert.ok(html.includes('phase-2'));
  assert.ok(!html.includes('>extra<'));
  assert.ok(!/\son[a-z]+\s*=/i.test(html));

  // Passing activeProject: group.slug (used by FEAT-053 mobile project-grouped Inbox) suppresses redundant project name
  const scopedRowHtml = renderMinimalInboxRowHtml(item, {
    projMap: PROJ_MAP,
    activeProject: 'handoff',
    formatRelative: () => '2m ago',
    formatStatusLabel: () => 'In Progress',
  });
  assert.ok(scopedRowHtml.includes('inbox-row-project'));
  assert.ok(!scopedRowHtml.includes('inbox-row-project-name'));
  assert.ok(!/\son[a-z]+\s*=/i.test(scopedRowHtml));

  // Pending proposals still render inline approval buttons
  const propMap = new Map([['FEAT-026', [{ id: 'prop-1', mode: 'plan' }]]]);
  const withPropHtml = renderMinimalInboxRowHtml(
    { ...item, pending_proposals_count: 1 },
    {
      projMap: PROJ_MAP,
      proposalsByItem: propMap,
      renderProposalActions: (p) => `<button type="button" data-approve-work="${p.id}">Approve &amp; Work</button>`,
    }
  );
  assert.ok(withPropHtml.includes('is-waiting'));
  assert.ok(withPropHtml.includes('data-approve-work="prop-1"'));
});

test('Board cards & List indicators differentiate active agents while reducing idle card clutter', () => {
  const statusColumns = [
    { key: 'todo', label: 'Todo' },
    { key: 'in_progress', label: 'In Progress' },
  ];

  // Bare idle card in single-project view with medium priority should have no noisy .card-meta block
  const bareIdleHtml = renderBoardCardHtml(
    {
      id: 'TASK-1',
      project: 'handoff',
      type: 'task',
      status: 'todo',
      priority: 'medium',
      title: 'Clean idle card',
      messages_count: 0,
      labels: [],
    },
    { projMap: PROJ_MAP, activeProject: 'handoff', statusColumns }
  );
  assert.ok(!bareIdleHtml.includes('card-meta'));
  assert.ok(!bareIdleHtml.includes('priority-pill'));
  assert.ok(!bareIdleHtml.includes('is-live'));

  // Active live card clearly highlighted with live dot + pill + secondary hover group
  const liveCardHtml = renderBoardCardHtml(
    {
      id: 'FEAT-026',
      project: 'handoff',
      type: 'feature',
      status: 'in_progress',
      priority: 'high',
      title: 'Active agent card',
      code_branch: 'feat/feat-026',
      messages_count: 3,
      labels: ['ui'],
      active_session: { id: 's1', status: 'running', action: 'orchestrate' },
    },
    { projMap: PROJ_MAP, activeProject: 'all', statusColumns }
  );
  assert.ok(liveCardHtml.includes('card is-live'));
  assert.ok(liveCardHtml.includes('card-live-pill is-live'));
  assert.ok(liveCardHtml.includes('Run Pipeline'));
  assert.ok(liveCardHtml.includes('priority-high'));
  assert.ok(liveCardHtml.includes('card-meta-secondary'));
  assert.ok(!/\son[a-z]+\s*=/i.test(liveCardHtml));

  assert.equal(renderListLiveIndicatorHtml({ id: 'X', status: 'todo' }), '');
  const listLive = renderListLiveIndicatorHtml({
    id: 'X',
    active_session: { status: 'queued', action: 'plan' },
  });
  assert.ok(listLive.includes('card-live-pill is-queued'));
  assert.ok(listLive.includes('Queued'));
  assert.equal(getItemLiveMeta({ id: 'X', status: 'done' }).dotClass, 'status-done');
});

test('Runner 1-line summary row condenses metadata into expandable Details panel and preserves state across refreshes', () => {
  const runner = {
    id: 'runner-vps-1',
    name: 'vps-main',
    hostname: 'srv2265528',
    is_online: true,
    max_concurrency: 3,
    last_heartbeat_at: '2026-12-15T17:00:00Z',
    capabilities: {
      transport: 'acp',
      managedBy: 'systemd',
      startedAt: '2026-12-15T10:00:00Z',
      hasGh: true,
      ghAuthenticated: true,
      terminalConnected: true,
      terminalActiveSessions: 1,
      terminalMaxSessions: 2,
      projectsDir: '/home/dev/github',
      projects: ['handoff', 'web'],
      harnesses: [
        { id: 'agy', name: 'Antigravity', installed: true, authenticated: true, models: ['flash', 'pro'] },
      ],
      quota: {
        harnesses: {
          agy: {
            buckets: [
              { window: '5h', percentRemaining: 84 },
              { window: 'weekly', percentRemaining: 62 },
            ],
          },
        },
      },
    },
  };

  const activeSessions = [
    { id: 's1', runner_id: 'runner-vps-1', status: 'running' },
    { id: 's2', runner_id: 'runner-vps-1', status: 'running' },
    { id: 's3', runner_id: 'runner-other', status: 'running' },
  ];

  assert.equal(getRunnerActiveCount('runner-vps-1', activeSessions), 2);

  // Default collapsed render
  const panelState = createRunnersPanelState();
  const collapsedHtml = renderRunnerSummaryRowHtml(runner, {
    activeSessions,
    isExpanded: panelState.expandedRunnerIds.has(runner.id),
    formatRelative: () => '12s ago',
  });

  // Summary row contains concise 1-line overview + compact actions
  const [summaryPart, detailsPart] = collapsedHtml.split('class="runner-details-panel"');
  assert.ok(summaryPart.includes('vps-main'));
  assert.ok(summaryPart.includes('Online'));
  assert.ok(summaryPart.includes('2/3 active'));
  assert.ok(summaryPart.includes('seen 12s ago'));
  assert.ok(summaryPart.includes('data-open-runner-terminal="runner-vps-1"'));
  assert.ok(summaryPart.includes('data-restart-runner="runner-vps-1"'));
  assert.ok(summaryPart.includes('data-toggle-runner-details="runner-vps-1"'));
  assert.ok(summaryPart.includes('aria-expanded="false"'));
  // Technical metadata is NOT in the 1-line summary
  assert.ok(!summaryPart.includes('srv2265528'));
  assert.ok(!summaryPart.includes('/home/dev/github'));
  assert.ok(!summaryPart.includes('5h 84%'));
  // Details panel is hidden by default and holds technical metadata + Update & Restart
  assert.ok(detailsPart.startsWith(' hidden>'));
  assert.ok(detailsPart.includes('srv2265528'));
  assert.ok(detailsPart.includes('concurrency: 3'));
  assert.ok(detailsPart.includes('systemd'));
  assert.ok(detailsPart.includes('agy ✓ (2) · 5h 84% · wk 62%'));
  assert.ok(detailsPart.includes('gh CLI ✓'));
  assert.ok(detailsPart.includes('/home/dev/github'));
  assert.ok(detailsPart.includes('handoff'));
  assert.ok(detailsPart.includes('data-update-restart-runner="runner-vps-1"'));
  assert.ok(!/\son[a-z]+\s*=/i.test(collapsedHtml));

  // Toggle open and simulate a 15s refresh re-render: open state is preserved
  assert.equal(toggleRunnerExpanded(panelState, runner.id), true);
  const refreshedOpenHtml = renderRunnerSummaryRowHtml(runner, {
    activeSessions: [{ id: 's1', runner_id: 'runner-vps-1', status: 'running' }],
    isExpanded: panelState.expandedRunnerIds.has(runner.id),
    formatRelative: () => '2s ago',
  });
  assert.ok(refreshedOpenHtml.includes('is-expanded'));
  assert.ok(refreshedOpenHtml.includes('aria-expanded="true"'));
  assert.ok(refreshedOpenHtml.includes('1/3 active'));
  assert.ok(!refreshedOpenHtml.includes('class="runner-details-panel" hidden>'));

  // Toggle closed again
  assert.equal(toggleRunnerExpanded(panelState, runner.id), false);
  assert.equal(panelState.expandedRunnerIds.has(runner.id), false);
});

test('Runners collapsible accordions auto-expand VPS Mappings only on provisioning/failed and preserve toggles across refreshes', () => {
  const panelState = createRunnersPanelState();
  const healthyProjects = [
    { slug: 'general', name: 'General' },
    { slug: 'handoff', name: 'Handoff', state: 'mapped' },
  ];
  const failingProjects = [
    { slug: 'handoff', name: 'Handoff', state: 'mapped' },
    { slug: 'newproj', name: 'NewProj', state: 'failed' },
  ];
  const provisioningProjects = [
    { slug: 'newproj', name: 'NewProj', state: 'provisioning' },
  ];

  const getStatus = (p) => ({ state: p.state || 'unmapped' });

  assert.equal(hasAttentionProjectMapping(healthyProjects, getStatus), false);
  assert.equal(hasAttentionProjectMapping(failingProjects, getStatus), true);
  assert.equal(hasAttentionProjectMapping(provisioningProjects, getStatus), true);

  // Default state when healthy: all three accordions collapsed
  assert.equal(
    resolveRunnersAccordionOpen('mappings', {
      overrides: panelState.accordionOverrides,
      hasAttentionMapping: false,
    }),
    false
  );
  assert.equal(
    resolveRunnersAccordionOpen('recent', { overrides: panelState.accordionOverrides }),
    false
  );
  assert.equal(
    resolveRunnersAccordionOpen('audit', { overrides: panelState.accordionOverrides }),
    false
  );

  // Auto-expands VPS Mappings when a project is provisioning or failed
  assert.equal(
    resolveRunnersAccordionOpen('mappings', {
      overrides: panelState.accordionOverrides,
      hasAttentionMapping: true,
    }),
    true
  );

  // User explicitly closes VPS Mappings even while failed -> preserved across 15s refresh
  assert.equal(toggleRunnersAccordion(panelState, 'mappings', { hasAttentionMapping: true }), false);
  assert.equal(
    resolveRunnersAccordionOpen('mappings', {
      overrides: panelState.accordionOverrides,
      hasAttentionMapping: true,
    }),
    false
  );

  // User explicitly opens Recent Completed Runs -> preserved across 15s refresh
  assert.equal(toggleRunnersAccordion(panelState, 'recent'), true);
  assert.equal(
    resolveRunnersAccordionOpen('recent', { overrides: panelState.accordionOverrides }),
    true
  );

  const accHtml = renderRunnersAccordionHtml({
    id: 'recent',
    title: 'Recent Completed Runs',
    count: 4,
    isOpen: false,
    bodyHtml: '<div>row</div>',
  });
  assert.ok(accHtml.includes('data-toggle-runners-accordion="recent"'));
  assert.ok(accHtml.includes('aria-expanded="false"'));
  assert.ok(accHtml.includes('class="runners-accordion-body" hidden'));
  assert.ok(!/\son[a-z]+\s*=/i.test(accHtml));
});

test('Frontend Phase 2 files comply with strict CSP (zero inline on* handlers)', () => {
  for (const rel of ['public/index.html', 'public/js/modules/minimal-views.js', 'public/js/app.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    // Reject HTML inline event attributes like onclick="..." or onerror='...'
    assert.equal(
      /<[^>]*\son[a-z]+\s*=\s*['"]/i.test(src),
      false,
      `${rel} must not contain inline HTML on* event handlers`
    );
  }
});
